import { deflateRawSync } from 'node:zlib';
import type { Request } from 'express';
import { type WirePerformanceStats, applyStreamMask } from '@phantomframe/shared';
import { AssetRegistry } from './sample-assets.js';
import { BotGuard } from './bot-guard.js';
import {
  type SessionRecord,
  SessionStore,
  type VerifyTokenResult,
  normalizeIp,
} from './session-store.js';
import {
  type CachedWireShares,
  type PreparedProtectedAsset,
  SessionShareCache,
  type SessionShareCacheEntry,
  prepareProtectedAsset,
} from './tile-pipeline.js';

export interface PreparedWireBundle {
  prepared: PreparedProtectedAsset;
  maskedShares: Uint8Array[];
  compressed: boolean;
  stats: WirePerformanceStats;
}

export class ServerContext {
  readonly assets: AssetRegistry;
  readonly sessionStore: SessionStore;
  readonly botGuard: BotGuard;

  private readonly shareCache: SessionShareCache;
  private readonly drmLoopCache = new Map<string, { combined: Uint8Array; kidHex: string }>();

  constructor(opts: {
    assets: AssetRegistry;
    sessionStore: SessionStore;
    botGuard: BotGuard;
    shareCacheMaxEntries?: number;
  }) {
    this.assets = opts.assets;
    this.sessionStore = opts.sessionStore;
    this.botGuard = opts.botGuard;
    this.shareCache = new SessionShareCache(opts.shareCacheMaxEntries ?? 128);

    this.sessionStore.onRevoke((session) => {
      this.shareCache.evictSession(session.sessionId);
      this.drmLoopCache.delete(session.sessionId);
    });
  }

  private getOrCreateCacheEntry(session: SessionRecord): SessionShareCacheEntry | undefined {
    const cached = this.shareCache.get(session.sessionId, session.epoch);
    if (cached) {
      return cached;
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
      {
        linearRgb: asset.linearRgb,
      },
    );

    return this.shareCache.set(session.sessionId, session.epoch, prepared);
  }

  getPreparedAsset(session: SessionRecord): PreparedProtectedAsset | undefined {
    return this.getOrCreateCacheEntry(session)?.prepared;
  }

  /**
   * Returns LRU-cached prepared shares along with masked (and optionally deflate-raw compressed
   * BEFORE masking) wire payloads and live `WirePerformanceStats` for WS & HTTP streaming.
   */
  getPreparedWireBundle(session: SessionRecord): PreparedWireBundle | undefined {
    const entry = this.getOrCreateCacheEntry(session);
    if (!entry) return undefined;

    const compressed = Boolean(session.supportsCompression);
    const existing = compressed ? entry.wireCompressed : entry.wireRaw;
    if (existing) {
      return {
        prepared: entry.prepared,
        maskedShares: existing.maskedShares,
        compressed: existing.compressed,
        stats: existing.stats,
      };
    }

    const { prepared } = entry;
    let rawBytes = 0;
    let wireBytes = 0;
    const maskedShares: Uint8Array[] = new Array(prepared.scrambledShares.length);

    for (let i = 0; i < prepared.scrambledShares.length; i++) {
      const shareRgba = prepared.scrambledShares[i];
      rawBytes += shareRgba.byteLength;
      const maskSeed = (session.streamSeed ^ (i + 1)) >>> 0;

      if (compressed) {
        // Compress structured image/share tiles BEFORE XOR masking for maximum compression ratio!
        const deflated = deflateRawSync(shareRgba, { level: 1 });
        const deflatedView = new Uint8Array(
          deflated.buffer,
          deflated.byteOffset,
          deflated.byteLength,
        );
        const masked = applyStreamMask(deflatedView, maskSeed);
        wireBytes += masked.byteLength;
        maskedShares[i] = masked;
      } else {
        const masked = applyStreamMask(shareRgba, maskSeed);
        wireBytes += masked.byteLength;
        maskedShares[i] = masked;
      }
    }

    const compressionRatio =
      wireBytes > 0 ? Math.round((rawBytes / wireBytes) * 1000) / 1000 : 1;

    const wireEntry: CachedWireShares = {
      compressed,
      maskedShares,
      stats: {
        serverSplitMs: prepared.serverSplitMs,
        rawBytes,
        wireBytes,
        compressionRatio,
        compressed,
      },
    };

    if (compressed) {
      entry.wireCompressed = wireEntry;
    } else {
      entry.wireRaw = wireEntry;
    }

    return {
      prepared,
      maskedShares,
      compressed,
      stats: wireEntry.stats,
    };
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
    this.shareCache.evictSession(sessionId);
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
