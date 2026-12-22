import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  FRAME_FLAG_COMPRESSED,
  FrameOpcode,
  type SessionInitResponse,
  type WirePerformanceStats,
  applyStreamMask,
  decodeFrame,
  encodeFrame,
} from '@phantomframe/shared';
import {
  type HandshakeMeta,
  PhantomStreamClient,
  type WebSocketLike,
  decompressDeflateRaw,
} from '../src/stream-client.js';

const enc = new TextEncoder();

class MockWebSocket implements WebSocketLike {
  binaryType = 'arraybuffer';
  readyState = 0; // CONNECTING
  sent: Uint8Array[] = [];
  closed = false;
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((fn) => fn !== listener),
    );
  }

  send(data: ArrayBufferLike | ArrayBufferView | string): void {
    if (data instanceof Uint8Array) {
      this.sent.push(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  emit(type: string, ev: unknown = {}): void {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }
}

const SAMPLE_SESSION: SessionInitResponse = {
  sessionToken: 'tok-abc-123',
  sessionId: 'sess-001',
  expiresAt: Date.now() + 120_000,
  wsUrl: '/ws/stream?token=tok-abc-123',
  fallbackChunkUrl: '/api/stream/observatory/chunk',
  drmLoopUrl: '/api/drm/observatory/loop.mp4',
  drmLicenseUrl: '/api/drm/clearkey/license',
  forensicTag: 'FTAG-99',
  tileGrid: { cols: 2, rows: 2 },
  shareCount: 2,
  width: 4,
  height: 4,
  supportsCompression: true,
  serverSplitMs: 3.4,
};

describe('PhantomStreamClient', () => {
  it('decompressDeflateRaw round-trips large buffers (> 64KB) bit-exactly without deadlocking', async () => {
    const raw = new Uint8Array(128 * 1024);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = ((i * 13) ^ (i >>> 5)) & 0xff;
    }
    const compressed = new Uint8Array(deflateRawSync(raw, { level: 1 }));
    const restored = await decompressDeflateRaw(compressed);
    expect(restored).toEqual(raw);
  });

  it('decodes compressed SHARE_CHUNK WS frames (FRAME_FLAG_COMPRESSED), tracks WirePerformanceStats, and advertises supportsCompression', async () => {
    const mockWs = new MockWebSocket();
    const receivedMeta: HandshakeMeta[] = [];
    const receivedStats: WirePerformanceStats[] = [];
    const receivedLut: Uint8Array[] = [];
    const receivedShares = new Map<number, Uint8Array>();
    const receivedEpochs: number[] = [];
    const receivedRevokes: string[] = [];

    let capturedInitBody: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        capturedInitBody = JSON.parse(init.body) as Record<string, unknown>;
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => SAMPLE_SESSION,
      };
    }) as unknown as typeof fetch;

    const client = new PhantomStreamClient({
      apiBaseUrl: 'http://localhost:3001',
      fetchImpl: mockFetch,
      webSocketFactory: () => {
        queueMicrotask(() => mockWs.emit('open'));
        return mockWs;
      },
      callbacks: {
        onHandshakeMeta: (m) => receivedMeta.push(m),
        onWireStats: (s) => receivedStats.push(s),
        onTileLut: ({ lut }) => receivedLut.push(lut),
        onShareChunk: ({ shareIndex, rgba }) => receivedShares.set(shareIndex, rgba),
        onRotateEpoch: ({ epoch }) => receivedEpochs.push(epoch),
        onRevoke: ({ reason }) => receivedRevokes.push(reason),
      },
    });

    const sess = await client.initSession({ assetId: 'observatory' });
    expect(sess.sessionId).toBe('sess-001');
    expect(capturedInitBody?.supportsCompression).toBe(true);

    const transport = await client.connect(sess);
    expect(transport).toBe('websocket');

    const seed = 0xdeadbeef;
    const meta: HandshakeMeta = {
      sessionId: 'sess-001',
      assetId: 'observatory',
      width: 64,
      height: 32,
      shareCount: 2,
      tileGrid: { cols: 2, rows: 2 },
      streamSeed: seed,
      forensicTag: 'FTAG-99',
      mode: 'chromatic-metamer',
      effectiveAlphaL: 0.18,
      effectiveAlphaC: 0.85,
      epoch: 1,
      serverSplitMs: 3.42,
      rawBytes: 16384,
      wireBytes: 6820,
      compressionRatio: 2.402,
      compressed: true,
    };

    // 1. HANDSHAKE_META with WirePerformanceStats
    await client.handleBinaryFrame(
      encodeFrame(FrameOpcode.HANDSHAKE_META, enc.encode(JSON.stringify(meta)), 1),
    );
    expect(receivedMeta).toHaveLength(1);
    expect(receivedMeta[0].streamSeed).toBe(seed);
    expect(client.getWireStats()).toEqual({
      serverSplitMs: 3.42,
      rawBytes: 16384,
      wireBytes: 6820,
      compressionRatio: 2.402,
      compressed: true,
    });
    expect(receivedStats).toHaveLength(1);

    // 2. TILE_LUT
    const lutBytes = new Uint8Array([0, 0, 0, 255, 1, 0, 0, 255, 0, 1, 0, 255, 1, 1, 0, 255]);
    await client.handleBinaryFrame(encodeFrame(FrameOpcode.TILE_LUT, lutBytes, 2));
    expect(receivedLut[0]).toEqual(lutBytes);

    // 3. Compressed SHARE_CHUNK (deflateRawSync -> applyStreamMask -> FRAME_FLAG_COMPRESSED)
    const rawShare0 = new Uint8Array(64 * 32 * 4);
    for (let i = 0; i < rawShare0.length; i += 4) {
      rawShare0[i] = ((i >> 2) & 0x3f) * 4;
      rawShare0[i + 1] = ((i >> 4) & 0x1f) * 8;
      rawShare0[i + 2] = 180;
      rawShare0[i + 3] = 255;
    }
    const deflated0 = new Uint8Array(deflateRawSync(rawShare0, { level: 1 }));
    expect(deflated0.byteLength).toBeLessThan(rawShare0.byteLength);

    const maskedDeflated0 = applyStreamMask(deflated0, (seed ^ 1) >>> 0);
    const chunkPayload0 = new Uint8Array(4 + maskedDeflated0.byteLength);
    chunkPayload0[0] = 0; // shareIndex
    chunkPayload0[1] = 2; // shareCount
    chunkPayload0.set(maskedDeflated0, 4);

    await client.handleBinaryFrame(
      encodeFrame(FrameOpcode.SHARE_CHUNK, chunkPayload0, 3, FRAME_FLAG_COMPRESSED),
    );
    expect(receivedShares.get(0)).toEqual(rawShare0);

    // 4. Uncompressed SHARE_CHUNK still works seamlessly
    const rawShare1 = new Uint8Array(4 * 4 * 4).map((_, i) => (i * 5 + 7) & 0xff);
    const masked1 = applyStreamMask(rawShare1, (seed ^ 2) >>> 0);
    const chunkPayload1 = new Uint8Array(4 + masked1.byteLength);
    chunkPayload1[0] = 1;
    chunkPayload1[1] = 2;
    chunkPayload1.set(masked1, 4);
    await client.handleBinaryFrame(encodeFrame(FrameOpcode.SHARE_CHUNK, chunkPayload1, 4));
    expect(receivedShares.get(1)).toEqual(rawShare1);

    // 5. Send CLIENT_TELEMETRY over active WS
    await client.sendTelemetry({
      type: 'toDataURL',
      timestamp: 123456,
      detail: 'Blocked',
    });
    expect(mockWs.sent).toHaveLength(1);
    const decodedTx = decodeFrame(mockWs.sent[0]);
    expect(decodedTx.opcode).toBe(FrameOpcode.CLIENT_TELEMETRY);
    expect(JSON.parse(new TextDecoder().decode(decodedTx.payload))).toMatchObject({
      type: 'toDataURL',
      detail: 'Blocked',
    });

    // 6. ROTATE_EPOCH + REVOKE
    await client.handleBinaryFrame(
      encodeFrame(
        FrameOpcode.ROTATE_EPOCH,
        enc.encode(JSON.stringify({ epoch: 2, streamSeed: 0x11223344 })),
        5,
      ),
    );
    expect(receivedEpochs).toEqual([2]);

    await client.handleBinaryFrame(
      encodeFrame(
        FrameOpcode.REVOKE,
        enc.encode(JSON.stringify({ reason: 'Tamper limit exceeded' })),
        6,
      ),
    );
    expect(receivedRevokes).toEqual(['Tamper limit exceeded']);
    expect(client.isRevoked()).toBe(true);
  });

  it('falls back to HTTP chunks with X-Compressed: deflate-raw, skips /watermark, and computes wireStats', async () => {
    const seed = 0x55aa1234;
    const rawLut = new Uint8Array([1, 0, 0, 255, 0, 0, 0, 255, 1, 1, 0, 255, 0, 1, 0, 255]);
    const rawShare0 = new Uint8Array(32 * 16 * 4).fill(0x2a);
    const rawShare1 = new Uint8Array(32 * 16 * 4).fill(0x7c);

    const deflated0 = new Uint8Array(deflateRawSync(rawShare0, { level: 1 }));
    const deflated1 = new Uint8Array(deflateRawSync(rawShare1, { level: 1 }));
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes('/lut')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Tile-Cols': '2',
            'X-Tile-Rows': '2',
            'X-Stream-Seed': String(seed),
            'X-Server-Split-Ms': '3.55',
          }),
          arrayBuffer: async () => rawLut.buffer.slice(0),
        };
      }
      if (u.includes('/chunk/0')) {
        const masked = applyStreamMask(deflated0, (seed ^ 1) >>> 0);
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Share-Index': '0',
            'X-Share-Count': '2',
            'X-Width': '32',
            'X-Height': '16',
            'X-Stream-Seed': String(seed),
            'X-Compressed': 'deflate-raw',
            'X-Raw-Bytes': String(rawShare0.byteLength),
            'X-Wire-Bytes': String(masked.byteLength),
            'X-Server-Split-Ms': '3.55',
          }),
          arrayBuffer: async () => masked.buffer.slice(0),
        };
      }
      if (u.includes('/chunk/1')) {
        const masked = applyStreamMask(deflated1, (seed ^ 2) >>> 0);
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Share-Index': '1',
            'X-Share-Count': '2',
            'X-Width': '32',
            'X-Height': '16',
            'X-Stream-Seed': String(seed),
            'X-Compressed': 'deflate-raw',
            'X-Raw-Bytes': String(rawShare1.byteLength),
            'X-Wire-Bytes': String(masked.byteLength),
            'X-Server-Split-Ms': '3.55',
          }),
          arrayBuffer: async () => masked.buffer.slice(0),
        };
      }
      if (u.includes('/api/telemetry')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, revoked: true, reason: 'HTTP threshold' }),
        };
      }
      return { ok: false, status: 404, statusText: 'Not Found' };
    }) as unknown as typeof fetch;

    const gotShares = new Map<number, Uint8Array>();
    let gotLut: Uint8Array | null = null;
    let revokeReason = '';

    const client = new PhantomStreamClient({
      apiBaseUrl: 'http://localhost:3001',
      fetchImpl: mockFetch,
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        queueMicrotask(() => ws.emit('error'));
        return ws;
      },
      callbacks: {
        onTileLut: ({ lut }) => {
          gotLut = lut;
        },
        onShareChunk: ({ shareIndex, rgba }) => {
          gotShares.set(shareIndex, rgba);
        },
        onRevoke: ({ reason }) => {
          revokeReason = reason;
        },
      },
    });

    const transport = await client.connect(SAMPLE_SESSION, 'observatory');
    expect(transport).toBe('http-fallback');
    expect(gotLut).toEqual(rawLut);
    expect(gotShares.get(0)).toEqual(rawShare0);
    expect(gotShares.get(1)).toEqual(rawShare1);

    // Must NEVER request /watermark in v2 watermark-free pipeline!
    expect(requestedUrls.some((u) => u.includes('/watermark'))).toBe(false);

    const stats = client.getWireStats();
    expect(stats).not.toBeNull();
    expect(stats?.compressed).toBe(true);
    expect(stats?.serverSplitMs).toBe(3.55);
    expect(stats?.rawBytes).toBe(rawShare0.byteLength + rawShare1.byteLength);
    expect(stats?.wireBytes).toBe(deflated0.byteLength + deflated1.byteLength);
    expect((stats?.compressionRatio ?? 0) > 1).toBe(true);

    // Telemetry over HTTP fallback triggers revocation if server returns { revoked: true }
    await client.sendTelemetry({ type: 'readPixels', timestamp: 999 });
    expect(revokeReason).toBe('HTTP threshold');
    expect(client.isRevoked()).toBe(true);
  });
});
