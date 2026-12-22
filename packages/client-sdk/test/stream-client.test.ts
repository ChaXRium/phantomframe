import { describe, expect, it, vi } from 'vitest';
import {
  FrameOpcode,
  type SessionInitResponse,
  applyStreamMask,
  decodeFrame,
  encodeFrame,
} from '@phantomframe/shared';
import {
  type HandshakeMeta,
  PhantomStreamClient,
  type WebSocketLike,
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
};

describe('PhantomStreamClient', () => {
  it('decodes binary WS HANDSHAKE_META, TILE_LUT, SHARE_CHUNK, WATERMARK_PLANE, ROTATE_EPOCH, REVOKE and sends CLIENT_TELEMETRY', async () => {
    const mockWs = new MockWebSocket();
    const receivedMeta: HandshakeMeta[] = [];
    const receivedLut: Uint8Array[] = [];
    const receivedShares = new Map<number, Uint8Array>();
    const receivedWatermarks: Uint8Array[] = [];
    const receivedEpochs: number[] = [];
    const receivedRevokes: string[] = [];

    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => SAMPLE_SESSION,
    })) as unknown as typeof fetch;

    const client = new PhantomStreamClient({
      apiBaseUrl: 'http://localhost:3001',
      fetchImpl: mockFetch,
      webSocketFactory: () => {
        queueMicrotask(() => mockWs.emit('open'));
        return mockWs;
      },
      callbacks: {
        onHandshakeMeta: (m) => receivedMeta.push(m),
        onTileLut: ({ lut }) => receivedLut.push(lut),
        onShareChunk: ({ shareIndex, rgba }) => receivedShares.set(shareIndex, rgba),
        onWatermarkPlane: ({ rgba }) => receivedWatermarks.push(rgba),
        onRotateEpoch: ({ epoch }) => receivedEpochs.push(epoch),
        onRevoke: ({ reason }) => receivedRevokes.push(reason),
      },
    });

    const sess = await client.initSession({ assetId: 'observatory' });
    expect(sess.sessionId).toBe('sess-001');

    const transport = await client.connect(sess);
    expect(transport).toBe('websocket');

    const seed = 0xdeadbeef;
    const meta: HandshakeMeta = {
      sessionId: 'sess-001',
      assetId: 'observatory',
      width: 4,
      height: 4,
      shareCount: 2,
      tileGrid: { cols: 2, rows: 2 },
      streamSeed: seed,
      forensicTag: 'FTAG-99',
      mode: 'chromatic-metamer',
      effectiveAlphaL: 0.18,
      effectiveAlphaC: 0.85,
      epoch: 1,
    };

    // 1. HANDSHAKE_META
    mockWs.emit('message', {
      data: encodeFrame(FrameOpcode.HANDSHAKE_META, enc.encode(JSON.stringify(meta)), 1)
        .buffer,
    });
    await Promise.resolve();
    expect(receivedMeta).toHaveLength(1);
    expect(receivedMeta[0].streamSeed).toBe(seed);

    // 2. TILE_LUT
    const lutBytes = new Uint8Array([0, 0, 0, 255, 1, 0, 0, 255, 0, 1, 0, 255, 1, 1, 0, 255]);
    mockWs.emit('message', {
      data: encodeFrame(FrameOpcode.TILE_LUT, lutBytes, 2).buffer,
    });
    await Promise.resolve();
    expect(receivedLut[0]).toEqual(lutBytes);

    // 3. SHARE_CHUNK (masked with streamSeed ^ (shareIndex + 1))
    const rawShare0 = new Uint8Array(4 * 4 * 4).map((_, i) => (i * 7 + 13) & 0xff);
    const masked0 = applyStreamMask(rawShare0, (seed ^ 1) >>> 0);
    const chunkPayload0 = new Uint8Array(4 + masked0.byteLength);
    chunkPayload0[0] = 0; // shareIndex
    chunkPayload0[1] = 2; // shareCount
    chunkPayload0.set(masked0, 4);
    mockWs.emit('message', {
      data: encodeFrame(FrameOpcode.SHARE_CHUNK, chunkPayload0, 3).buffer,
    });
    await Promise.resolve();
    expect(receivedShares.get(0)).toEqual(rawShare0);

    // 4. WATERMARK_PLANE (masked with streamSeed ^ 0x574d)
    const rawWm = new Uint8Array(4 * 4 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 3) & 0xff));
    const maskedWm = applyStreamMask(rawWm, (seed ^ 0x574d) >>> 0);
    mockWs.emit('message', {
      data: encodeFrame(FrameOpcode.WATERMARK_PLANE, maskedWm, 4).buffer,
    });
    await Promise.resolve();
    expect(receivedWatermarks[0]).toEqual(rawWm);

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
    mockWs.emit('message', {
      data: encodeFrame(
        FrameOpcode.ROTATE_EPOCH,
        enc.encode(JSON.stringify({ epoch: 2, streamSeed: 0x11223344 })),
        5,
      ).buffer,
    });
    await Promise.resolve();
    expect(receivedEpochs).toEqual([2]);

    mockWs.emit('message', {
      data: encodeFrame(
        FrameOpcode.REVOKE,
        enc.encode(JSON.stringify({ reason: 'Tamper limit exceeded' })),
        6,
      ).buffer,
    });
    await Promise.resolve();
    expect(receivedRevokes).toEqual(['Tamper limit exceeded']);
    expect(client.isRevoked()).toBe(true);
  });

  it('automatically falls back to HTTP chunk endpoints when WebSocket fails to connect', async () => {
    const seed = 0x55aa1234;
    const rawLut = new Uint8Array([1, 0, 0, 255, 0, 0, 0, 255, 1, 1, 0, 255, 0, 1, 0, 255]);
    const rawShare0 = new Uint8Array(4 * 4 * 4).fill(0x2a);
    const rawShare1 = new Uint8Array(4 * 4 * 4).fill(0x7c);
    const rawWm = new Uint8Array(4 * 4 * 4).fill(0x11);

    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/lut')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Tile-Cols': '2',
            'X-Tile-Rows': '2',
            'X-Stream-Seed': String(seed),
          }),
          arrayBuffer: async () => rawLut.buffer.slice(0),
        };
      }
      if (u.includes('/chunk/0')) {
        const masked = applyStreamMask(rawShare0, (seed ^ 1) >>> 0);
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Share-Index': '0',
            'X-Share-Count': '2',
            'X-Width': '4',
            'X-Height': '4',
            'X-Stream-Seed': String(seed),
          }),
          arrayBuffer: async () => masked.buffer.slice(0),
        };
      }
      if (u.includes('/chunk/1')) {
        const masked = applyStreamMask(rawShare1, (seed ^ 2) >>> 0);
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Share-Index': '1',
            'X-Share-Count': '2',
            'X-Width': '4',
            'X-Height': '4',
            'X-Stream-Seed': String(seed),
          }),
          arrayBuffer: async () => masked.buffer.slice(0),
        };
      }
      if (u.includes('/watermark')) {
        const masked = applyStreamMask(rawWm, (seed ^ 0x574d) >>> 0);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'X-Stream-Seed': String(seed) }),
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
    let gotWm: Uint8Array | null = null;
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
        onWatermarkPlane: ({ rgba }) => {
          gotWm = rgba;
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
    expect(gotWm).toEqual(rawWm);

    // Telemetry over HTTP fallback triggers revocation if server returns { revoked: true }
    await client.sendTelemetry({ type: 'readPixels', timestamp: 999 });
    expect(revokeReason).toBe('HTTP threshold');
    expect(client.isRevoked()).toBe(true);
  });
});
