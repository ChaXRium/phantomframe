import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  FrameOpcode,
  type TamperEvent,
  type TamperEventType,
  applyStreamMask,
  decodeFrame,
  encodeFrame,
} from '@phantomframe/shared';
import { ServerContext } from './server-context.js';
import { type SessionRecord, normalizeIp } from './session-store.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const VALID_TAMPER_TYPES = new Set<TamperEventType>([
  'toDataURL',
  'toBlob',
  'readPixels',
  'captureStream',
  'printScreen',
  'beforePrint',
  'headlessDetected',
]);

interface ActiveSocketState {
  ws: WebSocket;
  sessionId: string;
  seq: number;
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return new Uint8Array(data);
}

function extractIpFromUpgrade(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return normalizeIp(first);
  }
  return normalizeIp(req.socket.remoteAddress);
}

function buildShareChunkPayload(
  shareIndex: number,
  shareCount: number,
  scrambledShareRgba: Uint8Array,
  streamSeed: number,
): Uint8Array {
  const maskSeed = (streamSeed ^ (shareIndex + 1)) >>> 0;
  const masked = applyStreamMask(scrambledShareRgba, maskSeed);
  const payload = new Uint8Array(4 + masked.byteLength);
  payload[0] = shareIndex & 0xff;
  payload[1] = shareCount & 0xff;
  payload[2] = 0; // reserved u16be high byte
  payload[3] = 0; // reserved u16be low byte
  payload.set(masked, 4);
  return payload;
}

export interface WsStreamerHandle {
  wss: WebSocketServer;
  rotateSessionEpoch(sessionId: string): boolean;
  closeAll(): Promise<void>;
}

export function attachWsStreamer(
  httpServer: HttpServer,
  ctx: ServerContext,
): WsStreamerHandle {
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws/stream',
  });

  const activeBySession = new Map<string, Set<ActiveSocketState>>();

  const sendFrame = (state: ActiveSocketState, opcode: FrameOpcode, payload: Uint8Array): void => {
    if (state.ws.readyState !== WebSocket.OPEN) return;
    const frame = encodeFrame(opcode, payload, ++state.seq);
    state.ws.send(frame);
  };

  const sendRevokeAndClose = (
    ws: WebSocket,
    reason: string,
    closeCode = 4403,
    seq = 1,
  ): void => {
    if (ws.readyState === WebSocket.OPEN) {
      const payload = textEncoder.encode(JSON.stringify({ reason }));
      ws.send(encodeFrame(FrameOpcode.REVOKE, payload, seq));
    }
    try {
      ws.close(closeCode, reason.slice(0, 120));
    } catch {
      // Socket may already be closing.
    }
  };

  const streamPreparedFrames = (state: ActiveSocketState, session: SessionRecord): boolean => {
    const prepared = ctx.getPreparedAsset(session);
    if (!prepared) {
      sendRevokeAndClose(state.ws, `Asset "${session.assetId}" not found`, 4404, ++state.seq);
      return false;
    }

    // 1. TILE_LUT (0x02)
    sendFrame(state, FrameOpcode.TILE_LUT, prepared.tileLutRgba);

    // 2. SHARE_CHUNK (0x03) for each share
    for (let i = 0; i < prepared.scrambledShares.length; i++) {
      const chunkPayload = buildShareChunkPayload(
        i,
        prepared.shareCount,
        prepared.scrambledShares[i],
        session.streamSeed,
      );
      sendFrame(state, FrameOpcode.SHARE_CHUNK, chunkPayload);
    }

    // 3. WATERMARK_PLANE (0x04)
    const wmSeed = (session.streamSeed ^ 0x574d) >>> 0;
    const maskedWatermark = applyStreamMask(prepared.watermarkRgba, wmSeed);
    sendFrame(state, FrameOpcode.WATERMARK_PLANE, maskedWatermark);

    return true;
  };

  // Push REVOKE over active WebSockets whenever a session is revoked (via HTTP telemetry or API)
  const unsubscribeRevoke = ctx.sessionStore.onRevoke((session, reason) => {
    const sockets = activeBySession.get(session.sessionId);
    if (!sockets) return;
    for (const state of sockets) {
      sendRevokeAndClose(state.ws, reason, 4403, ++state.seq);
    }
    activeBySession.delete(session.sessionId);
  });

  wss.on('connection', (ws, req) => {
    const ip = extractIpFromUpgrade(req);
    const userAgent = req.headers['user-agent'] ?? '';

    if (ctx.botGuard.isBlocked(ip)) {
      sendRevokeAndClose(ws, 'Blocked IP: honeypot scraper trap triggered', 4403);
      return;
    }

    if (!ctx.botGuard.consumeRateLimit(ip)) {
      sendRevokeAndClose(ws, 'Rate limit exceeded', 4429);
      return;
    }

    let token: string | undefined;
    try {
      const parsedUrl = new URL(req.url ?? '/ws/stream', 'http://localhost');
      token = parsedUrl.searchParams.get('token') ?? undefined;
    } catch {
      sendRevokeAndClose(ws, 'Malformed WebSocket URL', 4400);
      return;
    }

    const verification = ctx.sessionStore.verifyToken(token, { ip, userAgent });
    if (!verification.valid || !verification.session) {
      sendRevokeAndClose(ws, verification.reason ?? 'Unauthorized session token', 4401);
      return;
    }

    const session = verification.session;
    const prepared = ctx.getPreparedAsset(session);
    if (!prepared) {
      sendRevokeAndClose(ws, `Asset "${session.assetId}" not found`, 4404);
      return;
    }

    const state: ActiveSocketState = {
      ws,
      sessionId: session.sessionId,
      seq: 0,
    };

    let sessionSet = activeBySession.get(session.sessionId);
    if (!sessionSet) {
      sessionSet = new Set();
      activeBySession.set(session.sessionId, sessionSet);
    }
    sessionSet.add(state);

    // 0x01 HANDSHAKE_META
    const handshakeMeta = {
      sessionId: session.sessionId,
      assetId: session.assetId,
      width: prepared.width,
      height: prepared.height,
      shareCount: prepared.shareCount,
      tileGrid: prepared.tileGrid,
      streamSeed: session.streamSeed,
      forensicTag: session.forensicTag,
      mode: prepared.mode,
      effectiveAlphaL: prepared.effectiveAlphaL,
      effectiveAlphaC: prepared.effectiveAlphaC,
      epoch: session.epoch,
    };
    sendFrame(state, FrameOpcode.HANDSHAKE_META, textEncoder.encode(JSON.stringify(handshakeMeta)));

    // 0x02 TILE_LUT -> 0x03 SHARE_CHUNK[0..N-1] -> 0x04 WATERMARK_PLANE
    streamPreparedFrames(state, session);

    ws.on('message', (raw) => {
      try {
        const bytes = rawDataToUint8Array(raw);
        const frame = decodeFrame(bytes);

        if (frame.opcode === FrameOpcode.CLIENT_TELEMETRY) {
          const parsed = JSON.parse(textDecoder.decode(frame.payload)) as Partial<TamperEvent>;
          if (typeof parsed.type === 'string' && VALID_TAMPER_TYPES.has(parsed.type as TamperEventType)) {
            ctx.sessionStore.recordTamper(session.sessionId, {
              type: parsed.type as TamperEventType,
              timestamp: typeof parsed.timestamp === 'number' ? parsed.timestamp : Date.now(),
              ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
            });
          }
        }
      } catch {
        // Ignore malformed client frames without crashing server.
      }
    });

    ws.on('close', () => {
      const set = activeBySession.get(session.sessionId);
      if (set) {
        set.delete(state);
        if (set.size === 0) {
          activeBySession.delete(session.sessionId);
        }
      }
    });
  });

  const rotateSessionEpoch = (sessionId: string): boolean => {
    const session = ctx.sessionStore.rotateEpoch(sessionId);
    if (!session) return false;
    ctx.evictSessionCaches(sessionId);

    const sockets = activeBySession.get(sessionId);
    if (!sockets || sockets.size === 0) return true;

    const rotatePayload = textEncoder.encode(
      JSON.stringify({ epoch: session.epoch, streamSeed: session.streamSeed }),
    );
    for (const state of sockets) {
      sendFrame(state, FrameOpcode.ROTATE_EPOCH, rotatePayload);
      streamPreparedFrames(state, session);
    }
    return true;
  };

  const closeAll = async (): Promise<void> => {
    unsubscribeRevoke();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    activeBySession.clear();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  };

  return {
    wss,
    rotateSessionEpoch,
    closeAll,
  };
}
