import {
  FRAME_FLAG_COMPRESSED,
  FrameOpcode,
  type ProtectionMode,
  type SessionInitResponse,
  type TamperEvent,
  type TileGrid,
  type WirePerformanceStats,
  applyStreamMask,
  decodeFrame,
  encodeFrame,
} from '@phantomframe/shared';

export interface SessionInitRequest {
  assetId: string;
  mode?: ProtectionMode;
  shareCount?: 2 | 3 | 4;
  alphaL?: number;
  alphaC?: number;
  watermarkText?: string;
  safeMode?: boolean;
  supportsCompression?: boolean;
  attentionLock?: boolean;
  touchHoldReveal?: boolean;
  apertureEnabled?: boolean;
  apertureRadius?: number;
  randomizedPhase?: boolean;
  clientSignals?: {
    webdriver?: boolean;
    renderer?: string;
    hz?: number;
    suspicious?: boolean;
  };
}

export interface HandshakeMeta {
  sessionId: string;
  assetId: string;
  width: number;
  height: number;
  shareCount: number;
  tileGrid: TileGrid;
  streamSeed: number;
  forensicTag: string;
  mode: ProtectionMode;
  effectiveAlphaL: number;
  effectiveAlphaC: number;
  epoch: number;
  serverSplitMs?: number;
  rawBytes?: number;
  wireBytes?: number;
  compressionRatio?: number;
  compressed?: boolean;
}

export interface TileLutData {
  lut: Uint8Array;
  cols: number;
  rows: number;
}

export interface ShareChunkData {
  shareIndex: number;
  shareCount: number;
  rgba: Uint8Array;
  width: number;
  height: number;
}

export interface WatermarkPlaneData {
  rgba: Uint8Array;
  width: number;
  height: number;
}

export interface RotateEpochEvent {
  epoch: number;
  streamSeed: number;
  serverSplitMs?: number;
  rawBytes?: number;
  wireBytes?: number;
  compressionRatio?: number;
  compressed?: boolean;
}

export interface RevokeEvent {
  reason: string;
}

export type StreamTransportMode = 'websocket' | 'http-fallback' | 'disconnected';

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: ArrayBufferLike | ArrayBufferView | string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener(type: string, listener: (ev: unknown) => void): void;
}

export interface StreamClientCallbacks {
  onSessionInit?: (session: SessionInitResponse) => void;
  onHandshakeMeta?: (meta: HandshakeMeta) => void;
  onWireStats?: (stats: WirePerformanceStats) => void;
  onTileLut?: (data: TileLutData) => void;
  onShareChunk?: (chunk: ShareChunkData) => void;
  onWatermarkPlane?: (wm: WatermarkPlaneData) => void;
  onRotateEpoch?: (ev: RotateEpochEvent) => void;
  onRevoke?: (ev: RevokeEvent) => void;
  onTransportChange?: (transport: StreamTransportMode) => void;
  onError?: (err: Error) => void;
}

export interface PhantomStreamClientOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  wsConnectTimeoutMs?: number;
  /** Override deflate-raw compression capability advertisement (defaults to `typeof DecompressionStream !== 'undefined'`). */
  supportsCompression?: boolean;
  callbacks?: StreamClientCallbacks;
}

const WS_OPEN = 1;
const WATERMARK_SEED_XOR = 0x574d;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Browser-native & Node 24-native deflate-raw decompressor using standard Web `DecompressionStream`.
 * Writes and reads concurrently so payloads larger than the stream buffer (~64 KB) never deadlock.
 */
export async function decompressDeflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not available in this runtime');
  }

  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  // Copy into a fresh ArrayBuffer-backed Uint8Array for strict BufferSource compatibility.
  const input = new Uint8Array(data.byteLength);
  input.set(data);

  const writeAll = async (): Promise<void> => {
    try {
      await writer.write(input);
      await writer.close();
    } finally {
      writer.releaseLock();
    }
  };

  const readAll = async (): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          totalLen += value.byteLength;
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (chunks.length === 1) {
      return chunks[0];
    }
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };

  const [, output] = await Promise.all([writeAll(), readAll()]);
  return output;
}

function trimTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function resolveHttpUrl(baseUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const cleanBase = trimTrailingSlash(baseUrl);
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

function resolveWebSocketUrl(baseUrl: string, wsPathOrUrl: string): string {
  if (/^wss?:\/\//i.test(wsPathOrUrl)) {
    return wsPathOrUrl;
  }
  let origin = trimTrailingSlash(baseUrl);
  if (!origin && typeof globalThis !== 'undefined' && 'location' in globalThis) {
    const loc = globalThis.location as Location | undefined;
    if (loc && loc.origin && loc.origin !== 'null') {
      origin = loc.origin;
    }
  }
  const cleanPath = wsPathOrUrl.startsWith('/') ? wsPathOrUrl : `/${wsPathOrUrl}`;
  if (/^https:\/\//i.test(origin)) {
    return `wss://${origin.slice('https://'.length)}${cleanPath}`;
  }
  if (/^http:\/\//i.test(origin)) {
    return `ws://${origin.slice('http://'.length)}${cleanPath}`;
  }
  return cleanPath;
}

function parseOptionalIntHeader(
  headers: Headers,
  name: string,
  fallback: number,
): number {
  const raw = headers.get(name);
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseOptionalFloatHeader(
  headers: Headers,
  name: string,
  fallback: number,
): number {
  const raw = headers.get(name);
  if (raw === null) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function normalizeWsBinaryData(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (
    typeof Blob !== 'undefined' &&
    data instanceof Blob &&
    typeof data.arrayBuffer === 'function'
  ) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return null;
}

function extractWireStats(source: {
  serverSplitMs?: number;
  rawBytes?: number;
  wireBytes?: number;
  compressionRatio?: number;
  compressed?: boolean;
}): WirePerformanceStats | null {
  if (
    typeof source.serverSplitMs !== 'number' &&
    typeof source.rawBytes !== 'number' &&
    typeof source.wireBytes !== 'number'
  ) {
    return null;
  }
  const rawBytes = typeof source.rawBytes === 'number' ? source.rawBytes : 0;
  const wireBytes = typeof source.wireBytes === 'number' ? source.wireBytes : rawBytes;
  const compressionRatio =
    typeof source.compressionRatio === 'number' && Number.isFinite(source.compressionRatio)
      ? source.compressionRatio
      : wireBytes > 0 && rawBytes > 0
        ? Number((rawBytes / wireBytes).toFixed(3))
        : 1;
  return {
    serverSplitMs: typeof source.serverSplitMs === 'number' ? source.serverSplitMs : 0,
    rawBytes,
    wireBytes,
    compressionRatio,
    compressed: Boolean(source.compressed),
  };
}

/**
 * Binary WebSocket + automatic HTTP fallback streaming client for PhantomFrame.
 *
 * Implements the v2 PhantomFrame wire contract:
 * - `POST /api/session/init` with `supportsCompression` capability -> `SessionInitResponse`
 * - Binary WS (`/ws/stream?token=...`) framed via `encodeFrame`/`decodeFrame`
 * - Native `DecompressionStream('deflate-raw')` unpacking when `FRAME_FLAG_COMPRESSED` or `X-Compressed: deflate-raw` is set
 * - Automatic HTTP fallback (`/api/stream/:assetId/{lut,chunk/:i}` — watermark endpoint skipped)
 * - Telemetry over WS `CLIENT_TELEMETRY` (`0x07`) with non-blocking HTTP + `navigator.sendBeacon` fallback
 */
export class PhantomStreamClient {
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly wsConnectTimeoutMs: number;
  private readonly defaultSupportsCompression: boolean;
  private callbacks: StreamClientCallbacks;

  private session: SessionInitResponse | null = null;
  private meta: HandshakeMeta | null = null;
  private wireStats: WirePerformanceStats | null = null;
  private activeAssetId = '';
  private streamSeed = 0;
  private tileGrid: TileGrid = { cols: 1, rows: 1 };
  private width = 1;
  private height = 1;
  private ws: WebSocketLike | null = null;
  private transport: StreamTransportMode = 'disconnected';
  private txSeq = 0;
  private revoked = false;
  private destroyed = false;

  constructor(options?: PhantomStreamClientOptions) {
    this.apiBaseUrl = options?.apiBaseUrl ?? '';
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.webSocketFactory =
      options?.webSocketFactory ??
      ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    this.wsConnectTimeoutMs = Math.max(250, options?.wsConnectTimeoutMs ?? 5000);
    this.defaultSupportsCompression =
      options?.supportsCompression !== undefined
        ? Boolean(options.supportsCompression)
        : typeof DecompressionStream !== 'undefined';
    this.callbacks = { ...(options?.callbacks ?? {}) };
  }

  setCallbacks(callbacks: StreamClientCallbacks): void {
    this.callbacks = { ...callbacks };
  }

  getSession(): SessionInitResponse | null {
    return this.session;
  }

  getMeta(): HandshakeMeta | null {
    return this.meta;
  }

  getWireStats(): WirePerformanceStats | null {
    return this.wireStats ? { ...this.wireStats } : null;
  }

  getTransport(): StreamTransportMode {
    return this.transport;
  }

  isRevoked(): boolean {
    return this.revoked;
  }

  /**
   * Initializes an ephemeral HMAC-signed streaming session via `POST /api/session/init`.
   */
  async initSession(request: SessionInitRequest): Promise<SessionInitResponse> {
    const url = resolveHttpUrl(this.apiBaseUrl, '/api/session/init');
    const body: SessionInitRequest = {
      ...request,
      supportsCompression:
        request.supportsCompression !== undefined
          ? request.supportsCompression
          : this.defaultSupportsCompression,
    };

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `Session init failed (${res.status}): ${detail || res.statusText}`,
      );
    }

    const session = (await res.json()) as SessionInitResponse;
    this.session = session;
    this.activeAssetId = request.assetId;
    this.tileGrid = { ...session.tileGrid };
    this.width = session.width;
    this.height = session.height;
    this.revoked = false;
    this.callbacks.onSessionInit?.(session);
    return session;
  }

  /**
   * Connects to the binary WebSocket stream, automatically falling back to HTTP chunk
   * endpoints if the WebSocket fails, rejects, or times out before opening.
   */
  async connect(
    sessionOverride?: SessionInitResponse,
    assetIdOverride?: string,
  ): Promise<'websocket' | 'http-fallback'> {
    const session = sessionOverride ?? this.session;
    if (!session) {
      throw new Error('Call initSession() or pass a SessionInitResponse before connect()');
    }
    this.session = session;
    if (assetIdOverride) {
      this.activeAssetId = assetIdOverride;
    }
    this.tileGrid = { ...session.tileGrid };
    this.width = session.width;
    this.height = session.height;
    this.revoked = false;
    this.closeSocket();

    const wsOpened = await this.tryOpenWebSocket(session);
    if (wsOpened) {
      this.setTransport('websocket');
      return 'websocket';
    }

    await this.fetchHttpFallback(session);
    this.setTransport('http-fallback');
    return 'http-fallback';
  }

  private tryOpenWebSocket(session: SessionInitResponse): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let socket: WebSocketLike;

      const finish = (opened: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(opened);
      };

      const wsUrl = resolveWebSocketUrl(this.apiBaseUrl, session.wsUrl);
      try {
        socket = this.webSocketFactory(wsUrl);
      } catch {
        finish(false);
        return;
      }

      this.ws = socket;
      try {
        socket.binaryType = 'arraybuffer';
      } catch {
        // Some custom mock sockets may expose binaryType differently
      }

      const onOpen = () => {
        finish(true);
      };

      const onError = () => {
        if (!settled) {
          this.closeSocket();
          finish(false);
        } else {
          this.callbacks.onError?.(new Error('WebSocket stream error'));
        }
      };

      const onClose = () => {
        if (!settled) {
          this.ws = null;
          finish(false);
        } else if (this.ws === socket) {
          this.ws = null;
          this.setTransport('disconnected');
        }
      };

      const onMessage = (rawEv: unknown) => {
        const data = (rawEv as { data?: unknown })?.data;
        void this.handleRawWsMessage(data);
      };

      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onClose);
      socket.addEventListener('message', onMessage);

      if (socket.readyState === WS_OPEN) {
        finish(true);
        return;
      }

      timer = setTimeout(() => {
        if (!settled) {
          this.closeSocket();
          finish(false);
        }
      }, this.wsConnectTimeoutMs);
    });
  }

  private async handleRawWsMessage(rawData: unknown): Promise<void> {
    if (this.destroyed) return;
    const bytes = await normalizeWsBinaryData(rawData);
    if (!bytes) return;
    try {
      await this.handleBinaryFrame(bytes);
    } catch (err) {
      this.callbacks.onError?.(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }

  /**
   * Decodes and dispatches a single PhantomFrame binary message.
   * For compressed `SHARE_CHUNK` frames (`FRAME_FLAG_COMPRESSED`), unmasks synchronously
   * with the current `streamSeed` and then decompresses via `DecompressionStream('deflate-raw')`.
   */
  async handleBinaryFrame(frameBytes: Uint8Array): Promise<void> {
    const frame = decodeFrame(frameBytes);

    switch (frame.opcode) {
      case FrameOpcode.HANDSHAKE_META: {
        const meta = JSON.parse(textDecoder.decode(frame.payload)) as HandshakeMeta;
        this.meta = meta;
        this.activeAssetId = meta.assetId;
        this.streamSeed = meta.streamSeed >>> 0;
        this.tileGrid = { ...meta.tileGrid };
        this.width = meta.width;
        this.height = meta.height;

        const stats = extractWireStats(meta);
        if (stats) {
          this.wireStats = stats;
          this.callbacks.onWireStats?.(stats);
        }

        this.callbacks.onHandshakeMeta?.(meta);
        break;
      }

      case FrameOpcode.TILE_LUT: {
        // Copy out of shared WS buffer so renderer zeroing does not mutate caller frame slices.
        const lut = new Uint8Array(frame.payload.byteLength);
        lut.set(frame.payload);
        this.callbacks.onTileLut?.({
          lut,
          cols: this.tileGrid.cols,
          rows: this.tileGrid.rows,
        });
        break;
      }

      case FrameOpcode.SHARE_CHUNK: {
        if (frame.payload.byteLength < 4) {
          throw new RangeError(
            `SHARE_CHUNK payload too short (${frame.payload.byteLength} bytes)`,
          );
        }
        const shareIndex = frame.payload[0];
        const shareCount = frame.payload[1];
        const masked = frame.payload.subarray(4);
        const maskSeed = (this.streamSeed ^ (shareIndex + 1)) >>> 0;
        const width = this.width;
        const height = this.height;
        const isCompressed = (frame.flags & FRAME_FLAG_COMPRESSED) !== 0;

        // Always unmask BEFORE decompressing (server masks after deflate-raw).
        const unmasked = applyStreamMask(masked, maskSeed);
        let rgba: Uint8Array;
        if (isCompressed) {
          try {
            rgba = await decompressDeflateRaw(unmasked);
          } finally {
            unmasked.fill(0);
          }
          if (this.destroyed) {
            rgba.fill(0);
            return;
          }
        } else {
          rgba = unmasked;
        }

        this.callbacks.onShareChunk?.({
          shareIndex,
          shareCount,
          rgba,
          width,
          height,
        });
        break;
      }

      case FrameOpcode.WATERMARK_PLANE: {
        const maskSeed = (this.streamSeed ^ WATERMARK_SEED_XOR) >>> 0;
        const rgba = applyStreamMask(frame.payload, maskSeed);
        this.callbacks.onWatermarkPlane?.({
          rgba,
          width: this.width,
          height: this.height,
        });
        break;
      }

      case FrameOpcode.ROTATE_EPOCH: {
        const rot = JSON.parse(textDecoder.decode(frame.payload)) as RotateEpochEvent;
        this.streamSeed = rot.streamSeed >>> 0;
        if (this.meta) {
          this.meta = {
            ...this.meta,
            epoch: rot.epoch,
            streamSeed: this.streamSeed,
          };
        }
        const stats = extractWireStats(rot);
        if (stats) {
          this.wireStats = stats;
          this.callbacks.onWireStats?.(stats);
        }
        this.callbacks.onRotateEpoch?.(rot);
        break;
      }

      case FrameOpcode.REVOKE: {
        const rev = JSON.parse(textDecoder.decode(frame.payload)) as RevokeEvent;
        this.revoked = true;
        this.closeSocket();
        this.setTransport('disconnected');
        this.callbacks.onRevoke?.(rev);
        break;
      }

      case FrameOpcode.CLIENT_TELEMETRY:
        // Client-to-server opcode; ignore if echoed.
        break;
    }
  }

  /**
   * Fetches tile LUT and share chunks over HTTP when WebSocket transport is
   * unavailable or blocked. v2 skips `/watermark` completely and decompresses
   * `X-Compressed: deflate-raw` chunks natively via `DecompressionStream`.
   */
  async fetchHttpFallback(sessionOverride?: SessionInitResponse): Promise<void> {
    const session = sessionOverride ?? this.session;
    if (!session) {
      throw new Error('No active session for HTTP fallback');
    }
    const assetId = this.resolveFallbackAssetId(session);
    const tokenParam = encodeURIComponent(session.sessionToken);
    const authHeaders = {
      Authorization: `Bearer ${session.sessionToken}`,
    };

    let serverSplitMs =
      typeof session.serverSplitMs === 'number' ? session.serverSplitMs : 0;

    // 1. Tile LUT
    const lutUrl = resolveHttpUrl(
      this.apiBaseUrl,
      `/api/stream/${encodeURIComponent(assetId)}/lut?token=${tokenParam}`,
    );
    const lutRes = await this.fetchImpl(lutUrl, {
      method: 'GET',
      headers: authHeaders,
    });
    if (!lutRes.ok) {
      throw new Error(`HTTP fallback LUT fetch failed (${lutRes.status})`);
    }
    const cols = parseOptionalIntHeader(
      lutRes.headers,
      'X-Tile-Cols',
      session.tileGrid.cols,
    );
    const rows = parseOptionalIntHeader(
      lutRes.headers,
      'X-Tile-Rows',
      session.tileGrid.rows,
    );
    const lutSeed = parseOptionalIntHeader(
      lutRes.headers,
      'X-Stream-Seed',
      this.streamSeed,
    );
    serverSplitMs = parseOptionalFloatHeader(
      lutRes.headers,
      'X-Server-Split-Ms',
      serverSplitMs,
    );
    this.tileGrid = { cols, rows };
    this.streamSeed = lutSeed >>> 0;
    const lutBytes = new Uint8Array(await lutRes.arrayBuffer());
    this.callbacks.onTileLut?.({ lut: lutBytes, cols, rows });

    // 2. Share Chunks (watermark endpoint is intentionally skipped in v2)
    const count = Math.max(1, session.shareCount);
    let totalRawBytes = 0;
    let totalWireBytes = 0;
    let anyCompressed = false;

    for (let i = 0; i < count; i++) {
      const chunkUrl = resolveHttpUrl(
        this.apiBaseUrl,
        `/api/stream/${encodeURIComponent(assetId)}/chunk/${i}?token=${tokenParam}`,
      );
      const chunkRes = await this.fetchImpl(chunkUrl, {
        method: 'GET',
        headers: authHeaders,
      });
      if (!chunkRes.ok) {
        throw new Error(
          `HTTP fallback chunk ${i} fetch failed (${chunkRes.status})`,
        );
      }
      const shareIndex = parseOptionalIntHeader(
        chunkRes.headers,
        'X-Share-Index',
        i,
      );
      const shareCount = parseOptionalIntHeader(
        chunkRes.headers,
        'X-Share-Count',
        count,
      );
      const width = parseOptionalIntHeader(
        chunkRes.headers,
        'X-Width',
        session.width,
      );
      const height = parseOptionalIntHeader(
        chunkRes.headers,
        'X-Height',
        session.height,
      );
      const chunkSeed = parseOptionalIntHeader(
        chunkRes.headers,
        'X-Stream-Seed',
        this.streamSeed,
      );
      const rawBytesHdr = parseOptionalIntHeader(chunkRes.headers, 'X-Raw-Bytes', 0);
      const wireBytesHdr = parseOptionalIntHeader(chunkRes.headers, 'X-Wire-Bytes', 0);
      serverSplitMs = parseOptionalFloatHeader(
        chunkRes.headers,
        'X-Server-Split-Ms',
        serverSplitMs,
      );
      const isCompressed =
        chunkRes.headers.get('X-Compressed')?.toLowerCase() === 'deflate-raw';

      this.width = width;
      this.height = height;
      this.streamSeed = chunkSeed >>> 0;

      const masked = new Uint8Array(await chunkRes.arrayBuffer());
      const wireLen = wireBytesHdr > 0 ? wireBytesHdr : masked.byteLength;
      const unmasked = applyStreamMask(
        masked,
        (this.streamSeed ^ (shareIndex + 1)) >>> 0,
      );
      masked.fill(0);

      let rgba: Uint8Array;
      if (isCompressed) {
        anyCompressed = true;
        try {
          rgba = await decompressDeflateRaw(unmasked);
        } finally {
          unmasked.fill(0);
        }
      } else {
        rgba = unmasked;
      }

      totalWireBytes += wireLen;
      totalRawBytes += rawBytesHdr > 0 ? rawBytesHdr : rgba.byteLength;

      this.callbacks.onShareChunk?.({
        shareIndex,
        shareCount,
        rgba,
        width,
        height,
      });
    }

    this.wireStats = {
      serverSplitMs,
      rawBytes: totalRawBytes,
      wireBytes: totalWireBytes,
      compressionRatio:
        totalWireBytes > 0 && totalRawBytes > 0
          ? Number((totalRawBytes / totalWireBytes).toFixed(3))
          : 1,
      compressed: anyCompressed,
    };
    this.callbacks.onWireStats?.(this.wireStats);
  }

  /**
   * Reports a tamper/security telemetry event asynchronously over the active binary WebSocket
   * (`FrameOpcode.CLIENT_TELEMETRY`), falling back to `POST /api/telemetry` (`keepalive: true`)
   * and `navigator.sendBeacon`.
   */
  async sendTelemetry(event: TamperEvent): Promise<void> {
    if (this.destroyed) return;

    const jsonBody = JSON.stringify(event);

    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        const payload = textEncoder.encode(jsonBody);
        const frame = encodeFrame(
          FrameOpcode.CLIENT_TELEMETRY,
          payload,
          ++this.txSeq,
        );
        this.ws.send(frame);
        return;
      } catch {
        // Fall through to HTTP telemetry fallback
      }
    }

    if (!this.session) return;
    const url = resolveHttpUrl(this.apiBaseUrl, '/api/telemetry');
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.session.sessionToken}`,
        },
        body: jsonBody,
      });
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as
          | { revoked?: boolean; reason?: string }
          | null;
        if (body?.revoked && !this.revoked) {
          this.revoked = true;
          this.closeSocket();
          this.setTransport('disconnected');
          this.callbacks.onRevoke?.({
            reason: body.reason ?? 'Session revoked after tamper threshold exceeded',
          });
        }
      }
    } catch {
      // Fallback to navigator.sendBeacon for page-unload / blocked-fetch telemetry delivery
      try {
        const nav =
          typeof globalThis !== 'undefined' && 'navigator' in globalThis
            ? (globalThis.navigator as { sendBeacon?: (u: string, d?: BodyInit | null) => boolean })
            : undefined;
        if (nav && typeof nav.sendBeacon === 'function' && typeof Blob !== 'undefined') {
          const beaconUrl = `${url}?token=${encodeURIComponent(this.session.sessionToken)}`;
          nav.sendBeacon(beaconUrl, new Blob([jsonBody], { type: 'application/json' }));
        }
      } catch {
        // Swallow transient telemetry transport failures
      }
    }
  }

  disconnect(): void {
    this.closeSocket();
    this.setTransport('disconnected');
  }

  destroy(): void {
    this.destroyed = true;
    this.disconnect();
    this.session = null;
    this.meta = null;
    this.wireStats = null;
  }

  private resolveFallbackAssetId(session: SessionInitResponse): string {
    if (this.activeAssetId) return this.activeAssetId;
    const match = /\/api\/stream\/([^/?]+)/.exec(session.fallbackChunkUrl);
    if (match && match[1]) {
      return decodeURIComponent(match[1]);
    }
    return 'default';
  }

  private closeSocket(): void {
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnect');
      } catch {
        // Ignore close errors on already-closed sockets
      }
      this.ws = null;
    }
  }

  private setTransport(next: StreamTransportMode): void {
    if (this.transport === next) return;
    this.transport = next;
    this.callbacks.onTransportChange?.(next);
  }
}
