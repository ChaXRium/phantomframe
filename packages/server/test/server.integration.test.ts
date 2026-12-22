import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import WebSocket from 'ws';
import {
  type DecodedFrame,
  FRAME_FLAG_COMPRESSED,
  FRAME_FLAG_NONE,
  FrameOpcode,
  type SessionInitResponse,
  applyPedestal,
  applyStreamMask,
  bytesToBase64Url,
  decodeFrame,
  encodeFrame,
  toLinear,
} from '@phantomframe/shared';
import {
  aes128CtrCrypt,
  extractBoxPayload,
  findIsoBoxes,
  inspectIsoBoxes,
  parseClearKeyLicensePayload,
} from '@phantomframe/drm';
import { reconstructLinearAverage } from '@phantomframe/perception';
import {
  type PhantomServerInstance,
  createPhantomServer,
  unscrambleRgbaTiles,
} from '../src/index.js';

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function collectWsFrames(
  ws: WebSocket,
  expectedCount: number,
  timeoutMs = 5000,
): Promise<DecodedFrame[]> {
  return new Promise((resolve, reject) => {
    const frames: DecodedFrame[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for ${expectedCount} WS frames (received ${frames.length})`,
        ),
      );
    }, timeoutMs);

    const onMessage = (data: WebSocket.RawData): void => {
      const bytes =
        data instanceof Uint8Array
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : new Uint8Array(data as ArrayBuffer);
      frames.push(decodeFrame(bytes));
      if (frames.length >= expectedCount) {
        cleanup();
        resolve(frames);
      }
    };

    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };

    const cleanup = (): void => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };

    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

describe('@phantomframe/server HTTP + WebSocket + DRM integration', () => {
  let server: PhantomServerInstance;
  let baseUrl: string;

  beforeAll(async () => {
    server = createPhantomServer({
      port: 0,
      host: '127.0.0.1',
      secret: 'integration-test-secret-key',
      sessionTtlMs: 60_000,
      tamperThreshold: 3,
    });
    const port = await server.start();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await server.stop();
  });

  it('serves /robots.txt, security headers, CORS, /api/health, and /api/assets', async () => {
    const robotsRes = await fetch(`${baseUrl}/robots.txt`);
    expect(robotsRes.status).toBe(200);
    expect(await robotsRes.text()).toBe('User-agent: *\nDisallow: /api/\nDisallow: /ws/\n');
    expect(robotsRes.headers.get('permissions-policy')).toBe('display-capture=()');
    expect(robotsRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(robotsRes.headers.get('referrer-policy')).toBe('no-referrer');

    const healthRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    const health = (await healthRes.json()) as {
      status: string;
      activeSessions: number;
      blockedIps: number;
    };
    expect(health.status).toBe('ok');
    expect(health.blockedIps).toBe(0);

    const assetsRes = await fetch(`${baseUrl}/api/assets`);
    expect(assetsRes.status).toBe(200);
    const { assets } = (await assetsRes.json()) as {
      assets: Array<{ id: string; title: string; width: number; height: number }>;
    };
    expect(assets.map((a) => a.id)).toEqual(['observatory', 'blueprint', 'botanical']);
    for (const a of assets) {
      expect(a.width).toBe(512);
      expect(a.height).toBe(320);
    }
  });

  it('completes full binary WebSocket handshake, share unmasking, LUT unscrambling, epoch rotation, and HTTP fallback', async () => {
    const initRes = await fetch(`${baseUrl}/api/session/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetId: 'observatory',
        mode: 'spatial-temporal-split',
        shareCount: 2,
        alphaL: 0.4,
        alphaC: 0.85,
        watermarkText: 'AGENT DEMO',
      }),
    });
    expect(initRes.status).toBe(200);
    const init = (await initRes.json()) as SessionInitResponse;
    expect(init.sessionToken).toBeTruthy();
    expect(init.width).toBe(512);
    expect(init.height).toBe(320);
    expect(init.shareCount).toBe(2);
    expect(init.tileGrid).toEqual({ cols: 8, rows: 8 });
    expect(init.wsUrl).toContain('/ws/stream?token=');
    expect(init.supportsCompression).toBe(false);
    expect(typeof init.serverSplitMs).toBe('number');
    expect(init.serverSplitMs!).toBeGreaterThanOrEqual(0);

    // 1. Connect over binary WebSocket and receive initial 4 watermark-free frames:
    //    HANDSHAKE_META + TILE_LUT + 2x SHARE_CHUNK (ZERO WATERMARK_PLANE frames!)
    const ws = new WebSocket(init.wsUrl);
    const initialFrames = await collectWsFrames(ws, 4);

    // Ensure no trailing 0x04 WATERMARK_PLANE arrives
    let extraWatermarkReceived = false;
    const wmSpy = (data: WebSocket.RawData): void => {
      const bytes =
        data instanceof Uint8Array
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : new Uint8Array(data as ArrayBuffer);
      if (decodeFrame(bytes).opcode === FrameOpcode.WATERMARK_PLANE) {
        extraWatermarkReceived = true;
      }
    };
    ws.on('message', wmSpy);
    await new Promise((r) => setTimeout(r, 40));
    ws.off('message', wmSpy);
    expect(extraWatermarkReceived).toBe(false);
    expect(initialFrames.some((f) => f.opcode === FrameOpcode.WATERMARK_PLANE)).toBe(false);

    expect(initialFrames[0].opcode).toBe(FrameOpcode.HANDSHAKE_META);
    const meta = JSON.parse(textDecoder.decode(initialFrames[0].payload)) as {
      sessionId: string;
      assetId: string;
      width: number;
      height: number;
      shareCount: number;
      tileGrid: { cols: number; rows: number };
      streamSeed: number;
      forensicTag: string;
      mode: string;
      effectiveAlphaL: number;
      effectiveAlphaC: number;
      epoch: number;
      serverSplitMs: number;
      rawBytes: number;
      wireBytes: number;
      compressionRatio: number;
      compressed: boolean;
    };
    expect(meta.sessionId).toBe(init.sessionId);
    expect(meta.assetId).toBe('observatory');
    expect(meta.forensicTag).toBe(init.forensicTag);
    expect(meta.epoch).toBe(1);
    expect(meta.compressed).toBe(false);
    expect(meta.rawBytes).toBe(512 * 320 * 4 * 2);
    expect(meta.wireBytes).toBe(meta.rawBytes);
    expect(meta.serverSplitMs).toBeGreaterThanOrEqual(0);

    expect(initialFrames[1].opcode).toBe(FrameOpcode.TILE_LUT);
    const wsLut = initialFrames[1].payload;
    expect(wsLut.byteLength).toBe(8 * 8 * 4);

    const shareFrames = [initialFrames[2], initialFrames[3]];
    const unscrambledShares: Uint8Array[] = [];
    for (let i = 0; i < 2; i++) {
      expect(shareFrames[i].opcode).toBe(FrameOpcode.SHARE_CHUNK);
      expect(shareFrames[i].flags).toBe(FRAME_FLAG_NONE);
      const payload = shareFrames[i].payload;
      expect(payload[0]).toBe(i); // shareIndex
      expect(payload[1]).toBe(2); // shareCount
      expect(payload[2]).toBe(0);
      expect(payload[3]).toBe(0);

      const maskedRgba = payload.subarray(4);
      const unmasked = applyStreamMask(maskedRgba, (meta.streamSeed ^ (i + 1)) >>> 0);
      const unscrambled = unscrambleRgbaTiles(
        unmasked,
        meta.width,
        meta.height,
        meta.tileGrid.cols,
        meta.tileGrid.rows,
        wsLut,
      );
      unscrambledShares.push(unscrambled);
    }

    // Reconstruct linear average and verify clean watermark-free fidelity against original observatory
    const reconstructed = reconstructLinearAverage(unscrambledShares, meta.width, meta.height);
    const origObs = server.assets.getAsset('observatory')!.rgba;
    let absLinErr = 0;
    for (let i = 0; i < meta.width * meta.height; i++) {
      const off = i * 4;
      for (let c = 0; c < 3; c++) {
        absLinErr += Math.abs(
          applyPedestal(toLinear(origObs[off + c] / 255), 0.06) -
            toLinear(reconstructed[off + c] / 255),
        );
      }
    }
    expect(absLinErr / (meta.width * meta.height * 3)).toBeLessThan(0.005);

    // 2. HTTP chunk fallback endpoints must match exact WS bytes & headers
    const lutRes = await fetch(`${init.fallbackChunkUrl}/lut`, {
      headers: { Authorization: `Bearer ${init.sessionToken}` },
    });
    expect(lutRes.status).toBe(200);
    expect(lutRes.headers.get('cache-control')).toBe('no-store');
    expect(lutRes.headers.get('x-robots-tag')).toBe('noindex, noimageindex');
    expect(lutRes.headers.get('x-tile-cols')).toBe('8');
    expect(lutRes.headers.get('x-tile-rows')).toBe('8');
    expect(Number(lutRes.headers.get('x-stream-seed'))).toBe(meta.streamSeed);
    const httpLut = new Uint8Array(await lutRes.arrayBuffer());
    expect(Buffer.compare(httpLut, wsLut)).toBe(0);

    const chunk0Res = await fetch(
      `${init.fallbackChunkUrl}/chunk/0?token=${encodeURIComponent(init.sessionToken)}`,
    );
    expect(chunk0Res.status).toBe(200);
    expect(chunk0Res.headers.get('x-share-index')).toBe('0');
    expect(chunk0Res.headers.get('x-share-count')).toBe('2');
    expect(chunk0Res.headers.get('x-width')).toBe('512');
    expect(chunk0Res.headers.get('x-height')).toBe('320');
    expect(chunk0Res.headers.get('x-compressed')).toBeNull();
    const httpChunk0 = new Uint8Array(await chunk0Res.arrayBuffer());
    expect(Buffer.compare(httpChunk0, shareFrames[0].payload.subarray(4))).toBe(0);

    // Watermark plane HTTP endpoint returns 204 No Content
    const wmRes = await fetch(`${init.fallbackChunkUrl}/watermark`, {
      headers: { Authorization: `Bearer ${init.sessionToken}` },
    });
    expect(wmRes.status).toBe(204);

    // 3. Epoch rotation over live WebSocket pushes ROTATE_EPOCH + fresh LUT + 2x chunks (ZERO WATERMARK_PLANE)
    const rotationPromise = collectWsFrames(ws, 4);
    expect(server.rotateSessionEpoch(init.sessionId)).toBe(true);
    const rotatedFrames = await rotationPromise;
    expect(rotatedFrames[0].opcode).toBe(FrameOpcode.ROTATE_EPOCH);
    const rotMeta = JSON.parse(textDecoder.decode(rotatedFrames[0].payload)) as {
      epoch: number;
      streamSeed: number;
    };
    expect(rotMeta.epoch).toBe(2);
    expect(rotMeta.streamSeed).not.toBe(meta.streamSeed);
    expect(rotatedFrames[1].opcode).toBe(FrameOpcode.TILE_LUT);
    expect(rotatedFrames[2].opcode).toBe(FrameOpcode.SHARE_CHUNK);
    expect(rotatedFrames[3].opcode).toBe(FrameOpcode.SHARE_CHUNK);
    expect(rotatedFrames.some((f) => f.opcode === FrameOpcode.WATERMARK_PLANE)).toBe(false);

    ws.close();
  });

  it('compresses SHARE_CHUNK payloads with deflate-raw BEFORE masking when supportsCompression: true (WS + HTTP)', async () => {
    const initRes = await fetch(`${baseUrl}/api/session/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetId: 'blueprint',
        mode: 'chromatic-metamer',
        shareCount: 2,
        alphaC: 0.85,
        supportsCompression: true,
      }),
    });
    expect(initRes.status).toBe(200);
    const init = (await initRes.json()) as SessionInitResponse;
    expect(init.supportsCompression).toBe(true);
    expect(typeof init.serverSplitMs).toBe('number');

    const ws = new WebSocket(init.wsUrl);
    const frames = await collectWsFrames(ws, 4);
    expect(frames.some((f) => f.opcode === FrameOpcode.WATERMARK_PLANE)).toBe(false);

    expect(frames[0].opcode).toBe(FrameOpcode.HANDSHAKE_META);
    const meta = JSON.parse(textDecoder.decode(frames[0].payload)) as {
      streamSeed: number;
      width: number;
      height: number;
      tileGrid: { cols: number; rows: number };
      serverSplitMs: number;
      rawBytes: number;
      wireBytes: number;
      compressionRatio: number;
      compressed: boolean;
    };
    expect(meta.compressed).toBe(true);
    expect(meta.rawBytes).toBe(512 * 320 * 4 * 2);
    // Deflate-raw before XOR masking dramatically shrinks structured share bytes
    expect(meta.wireBytes).toBeLessThan(meta.rawBytes * 0.75);
    expect(meta.compressionRatio).toBeGreaterThan(1.3);

    const wsLut = frames[1].payload;
    const unscrambledShares: Uint8Array[] = [];

    for (let i = 0; i < 2; i++) {
      const shareFrame = frames[2 + i];
      expect(shareFrame.opcode).toBe(FrameOpcode.SHARE_CHUNK);
      expect(shareFrame.flags).toBe(FRAME_FLAG_COMPRESSED);
      expect(shareFrame.payload[0]).toBe(i);
      expect(shareFrame.payload[1]).toBe(2);

      // Unmask -> inflateRawSync -> unscrambleRgbaTiles
      const maskedDeflated = shareFrame.payload.subarray(4);
      expect(maskedDeflated.byteLength).toBeLessThan(512 * 320 * 4);
      const deflated = applyStreamMask(maskedDeflated, (meta.streamSeed ^ (i + 1)) >>> 0);
      const inflated = new Uint8Array(inflateRawSync(deflated));
      expect(inflated.byteLength).toBe(512 * 320 * 4);

      const unscrambled = unscrambleRgbaTiles(
        inflated,
        meta.width,
        meta.height,
        meta.tileGrid.cols,
        meta.tileGrid.rows,
        wsLut,
      );
      unscrambledShares.push(unscrambled);

      // HTTP fallback chunk must expose X-Compressed: deflate-raw and return identical cached wire bytes!
      const httpChunkRes = await fetch(
        `${init.fallbackChunkUrl}/chunk/${i}?token=${encodeURIComponent(init.sessionToken)}`,
      );
      expect(httpChunkRes.status).toBe(200);
      expect(httpChunkRes.headers.get('x-compressed')).toBe('deflate-raw');
      expect(Number(httpChunkRes.headers.get('x-raw-bytes'))).toBe(512 * 320 * 4);
      expect(Number(httpChunkRes.headers.get('x-wire-bytes'))).toBe(maskedDeflated.byteLength);
      const httpChunkBytes = new Uint8Array(await httpChunkRes.arrayBuffer());
      expect(Buffer.compare(httpChunkBytes, maskedDeflated)).toBe(0);
    }

    // Reconstructed linear average matches original blueprint cleanly
    const reconstructed = reconstructLinearAverage(unscrambledShares, meta.width, meta.height);
    const origBp = server.assets.getAsset('blueprint')!.rgba;
    let absLinErr = 0;
    for (let i = 0; i < meta.width * meta.height; i++) {
      const off = i * 4;
      for (let c = 0; c < 3; c++) {
        absLinErr += Math.abs(
          applyPedestal(toLinear(origBp[off + c] / 255), 0.06) -
            toLinear(reconstructed[off + c] / 255),
        );
      }
    }
    expect(absLinErr / (meta.width * meta.height * 3)).toBeLessThan(0.005);

    ws.close();
  });

  it('completes ClearKey fMP4 + license challenge/response round-trip and decrypts mdat', async () => {
    const initRes = await fetch(`${baseUrl}/api/session/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetId: 'blueprint', mode: 'drm-loop' }),
    });
    expect(initRes.status).toBe(200);
    const init = (await initRes.json()) as SessionInitResponse;
    expect(init.shareCount).toBe(1);

    // Fetch encrypted fMP4 loop
    const mp4Res = await fetch(init.drmLoopUrl);
    expect(mp4Res.status).toBe(200);
    expect(mp4Res.headers.get('content-type')).toContain('video/mp4');
    const mp4Bytes = new Uint8Array(await mp4Res.arrayBuffer());

    const boxes = inspectIsoBoxes(mp4Bytes);
    expect(findIsoBoxes(boxes, 'ftyp').length).toBe(1);
    expect(findIsoBoxes(boxes, 'moov').length).toBe(1);
    expect(findIsoBoxes(boxes, 'pssh').length).toBe(1);
    expect(findIsoBoxes(boxes, 'moof').length).toBe(1);
    expect(findIsoBoxes(boxes, 'mdat').length).toBe(1);

    // Extract KID from tenc box and IV from senc box
    const tencBox = findIsoBoxes(boxes, 'tenc')[0];
    const tencPayload = extractBoxPayload(mp4Bytes, tencBox);
    // tenc fullbox: 4 bytes version/flags + 4 bytes (res, res, isProtected, ivSize) + 16 bytes KID
    const extractedKid = tencPayload.subarray(8, 24);
    const kidB64Url = bytesToBase64Url(extractedKid);

    // Request ClearKey license with matching KID
    const licenseRes = await fetch(init.drmLicenseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${init.sessionToken}`,
      },
      body: JSON.stringify({
        kids: [kidB64Url],
        type: 'temporary',
      }),
    });
    expect(licenseRes.status).toBe(200);
    expect(licenseRes.headers.get('content-type')).toContain('application/json');
    const licenseBytes = new Uint8Array(await licenseRes.arrayBuffer());
    const entries = parseClearKeyLicensePayload(licenseBytes);
    expect(entries).toHaveLength(1);
    expect(entries[0].kid).toEqual(extractedKid);

    // Decrypt mdat payload using returned key + senc IV and verify AVCC IDR NAL header (0x65)
    const sencBox = findIsoBoxes(boxes, 'senc')[0];
    const sencPayload = extractBoxPayload(mp4Bytes, sencBox);
    const iv = sencPayload.subarray(8, 24);
    const mdatBox = findIsoBoxes(boxes, 'mdat')[0];
    const encryptedMdat = extractBoxPayload(mp4Bytes, mdatBox);
    const decryptedSample = aes128CtrCrypt(entries[0].key, iv, encryptedMdat);
    // AVCC 4-byte length prefix followed by IDR NAL header byte 0x65
    expect(decryptedSample[4]).toBe(0x65);

    // Wrong KID must be rejected with 403
    const wrongKidRes = await fetch(init.drmLicenseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${init.sessionToken}`,
      },
      body: JSON.stringify({
        kids: [bytesToBase64Url(new Uint8Array(16).fill(0xaa))],
        type: 'temporary',
      }),
    });
    expect(wrongKidRes.status).toBe(403);
  });

  it('serves valid decoy PNG (never real artwork) and revokes sessions via /api/telemetry + WS REVOKE', async () => {
    // 1. Validate /api/decoy/:assetId.png PNG signature and decoded dimensions
    const decoyRes = await fetch(`${baseUrl}/api/decoy/observatory.png`);
    expect(decoyRes.status).toBe(200);
    expect(decoyRes.headers.get('content-type')).toContain('image/png');
    expect(decoyRes.headers.get('x-phantomframe-decoy')).toBe('true');
    const decoyBuf = Buffer.from(await decoyRes.arrayBuffer());
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(Array.from(decoyBuf.subarray(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const decodedDecoy = PNG.sync.read(decoyBuf);
    expect(decodedDecoy.width).toBe(512);
    expect(decodedDecoy.height).toBe(320);

    const realObservatory = server.assets.getAsset('observatory')!.rgba;
    let diffPixels = 0;
    for (let i = 0; i < realObservatory.byteLength; i += 4) {
      if (
        decodedDecoy.data[i] !== realObservatory[i] ||
        decodedDecoy.data[i + 1] !== realObservatory[i + 1] ||
        decodedDecoy.data[i + 2] !== realObservatory[i + 2]
      ) {
        diffPixels++;
      }
    }
    expect(diffPixels).toBeGreaterThan(512 * 320 * 0.8);

    // 2. Telemetry threshold revocation pushes 0x06 REVOKE over active WebSocket
    const initRes = await fetch(`${baseUrl}/api/session/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetId: 'botanical' }),
    });
    const init = (await initRes.json()) as SessionInitResponse;
    const ws = new WebSocket(init.wsUrl);
    await collectWsFrames(ws, 4); // drain initial handshake + LUT + 2x shares (no watermark plane)

    const revokePromise = collectWsFrames(ws, 1);

    const t1 = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${init.sessionToken}`,
      },
      body: JSON.stringify({ type: 'toDataURL', timestamp: Date.now() }),
    });
    expect(await t1.json()).toEqual({ ok: true, revoked: false, tamperCount: 1 });

    // Also test CLIENT_TELEMETRY sent directly over WebSocket (counts as tamper #2)
    ws.send(
      encodeFrame(
        FrameOpcode.CLIENT_TELEMETRY,
        textEncoder.encode(JSON.stringify({ type: 'toBlob', timestamp: Date.now() })),
        99,
      ),
    );
    await new Promise((r) => setTimeout(r, 50));

    // 3rd tamper hits threshold -> revokes session & pushes REVOKE frame over WS
    const t3 = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${init.sessionToken}`,
      },
      body: JSON.stringify({ type: 'printScreen', timestamp: Date.now() }),
    });
    expect(await t3.json()).toEqual({ ok: true, revoked: true, tamperCount: 3 });

    const [revokeFrame] = await revokePromise;
    expect(revokeFrame.opcode).toBe(FrameOpcode.REVOKE);
    const revokeBody = JSON.parse(textDecoder.decode(revokeFrame.payload)) as { reason: string };
    expect(revokeBody.reason).toContain('Tamper event threshold reached');

    // Subsequent chunk fetch with revoked token must fail with 401
    const afterRevokeRes = await fetch(`${init.fallbackChunkUrl}/lut`, {
      headers: { Authorization: `Bearer ${init.sessionToken}` },
    });
    expect(afterRevokeRes.status).toBe(401);
  });

  it('flags scraper IP on /api/honeypot/:token.png and blocks subsequent session init with 403', async () => {
    const trapIp = '203.0.113.77';
    const honeypotRes = await fetch(`${baseUrl}/api/honeypot/bait-token-42.png`, {
      headers: { 'X-Forwarded-For': trapIp },
    });
    expect(honeypotRes.status).toBe(200);
    expect(honeypotRes.headers.get('content-type')).toContain('image/png');
    expect(honeypotRes.headers.get('x-phantomframe-honeypot')).toBe('triggered');
    const trapBuf = Buffer.from(await honeypotRes.arrayBuffer());
    expect(Array.from(trapBuf.subarray(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);

    expect(server.botGuard.isBlocked(trapIp)).toBe(true);
    expect(server.botGuard.getBlockedCount()).toBeGreaterThanOrEqual(1);

    // Health reflects blocked IP count
    const healthRes = await fetch(`${baseUrl}/api/health`);
    const health = (await healthRes.json()) as { blockedIps: number };
    expect(health.blockedIps).toBeGreaterThanOrEqual(1);

    // Trapped IP is blocked with 403 on session init
    const blockedInit = await fetch(`${baseUrl}/api/session/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': trapIp,
      },
      body: JSON.stringify({ assetId: 'observatory' }),
    });
    expect(blockedInit.status).toBe(403);

    // Clean up trapped IP
    server.botGuard.unblockIp(trapIp);
  });
});
