import type { Request } from 'express';
import { AssetRegistry } from './sample-assets.js';
import { BotGuard } from './bot-guard.js';
import {
  type SessionRecord,
  SessionStore,
  type VerifyTokenResult,
  normalizeIp,
} from './session-store.js';
import { type PreparedProtectedAsset, prepareProtectedAsset } from './tile-pipeline.js';

interface CachedPreparedAsset {
  epoch: number;
  prepared: PreparedProtectedAsset;
}

export class ServerContext {
  readonly assets: AssetRegistry;
  readonly sessionStore: SessionStore;
  readonly botGuard: BotGuard;

  private readonly preparedCache = new Map<string, CachedPreparedAsset>();
  private readonly drmLoopCache = new Map<string, { combined: Uint8Array; kidHex: string }>();

  constructor(opts: {
    assets: AssetRegistry;
    sessionStore: SessionStore;
    botGuard: BotGuard;
  }) {
    this.assets = opts.assets;
    this.sessionStore = opts.sessionStore;
    this.botGuard = opts.botGuard;

    this.sessionStore.onRevoke((session) => {
      this.preparedCache.delete(session.sessionId);
      this.drmLoopCache.delete(session.sessionId);
    });
  }

  getPreparedAsset(session: SessionRecord): PreparedProtectedAsset | undefined {
    const cached = this.preparedCache.get(session.sessionId);
    if (cached && cached.epoch === session.epoch) {
      return cached.prepared;
    }

    const asset = this.assets.getAsset(session.assetId);
    if (!asset) return undefined;

    const prepared = prepareProtectedAsset(
      asset.rgba,
      asset.info.width,
      asset.info.height,
      session.config,
      {
        sessionId: session.sessionId,
        streamSeed: session.streamSeed,
        forensicTag: session.forensicTag,
        epoch: session.epoch,
      },
    );

    this.preparedCache.set(session.sessionId, {
      epoch: session.epoch,
      prepared,
    });

    return prepared;
  }

  getCachedDrmLoop(sessionId: string): { combined: Uint8Array; kidHex: string } | undefined {
    return this.drmLoopCache.get(sessionId);
  }

  setCachedDrmLoop(
    sessionId: string,
    entry: { combined: Uint8Array; kidHex: string },
  ): void {
    this.drmLoopCache.set(sessionId, entry);
  }

  evictSessionCaches(sessionId: string): void {
    this.preparedCache.delete(sessionId);
    this.drmLoopCache.delete(sessionId);
  }
}

export function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return normalizeIp(first);
  }
  return normalizeIp(req.socket.remoteAddress ?? req.ip);
}

export function extractSessionToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.length > 0) {
    return queryToken;
  }
  return undefined;
}

export function verifyRequestSession(req: Request, ctx: ServerContext): VerifyTokenResult {
  const token = extractSessionToken(req);
  const ip = extractClientIp(req);
  const userAgent = req.get('user-agent') ?? '';
  return ctx.sessionStore.verifyToken(token, { ip, userAgent });
}
