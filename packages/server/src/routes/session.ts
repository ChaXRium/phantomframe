import { Router } from 'express';
import {
  type ProtectionMode,
  type SessionInitResponse,
  type ShareConfig,
  type TamperEvent,
  type TamperEventType,
  type TileGrid,
} from '@phantomframe/shared';
import type { ClientSignals } from '../bot-guard.js';
import {
  ServerContext,
  extractClientIp,
  verifyRequestSession,
} from '../server-context.js';

const VALID_MODES = new Set<ProtectionMode>([
  'chromatic-metamer',
  'spatial-temporal-split',
  'watermark-cancel',
  'zero-leakage-crypto',
  'drm-loop',
  'safe-static',
]);

const VALID_TAMPER_TYPES = new Set<TamperEventType>([
  'toDataURL',
  'toBlob',
  'readPixels',
  'captureStream',
  'printScreen',
  'beforePrint',
  'headlessDetected',
]);

interface SessionInitRequestBody {
  assetId?: unknown;
  mode?: unknown;
  shareCount?: unknown;
  alphaL?: unknown;
  alphaC?: unknown;
  epsilon?: unknown;
  watermarkText?: unknown;
  watermarkStrength?: unknown;
  safeMode?: unknown;
  redFlashGuard?: unknown;
  tileGrid?: unknown;
  supportsCompression?: unknown;
  attentionLock?: unknown;
  touchHoldReveal?: unknown;
  apertureEnabled?: unknown;
  apertureRadius?: unknown;
  randomizedPhase?: unknown;
  clientSignals?: unknown;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function parseClientSignals(raw: unknown): ClientSignals | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    ...(typeof obj.webdriver === 'boolean' ? { webdriver: obj.webdriver } : {}),
    ...(typeof obj.renderer === 'string' ? { renderer: obj.renderer } : {}),
    ...(typeof obj.hz === 'number' && Number.isFinite(obj.hz) ? { hz: obj.hz } : {}),
  };
}

function parseTileGrid(raw: unknown, width: number, height: number): TileGrid | null {
  if (raw === undefined) {
    return { cols: 8, rows: 8 };
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const cols = obj.cols;
  const rows = obj.rows;
  if (
    typeof cols !== 'number' ||
    typeof rows !== 'number' ||
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols <= 0 ||
    rows <= 0 ||
    width % cols !== 0 ||
    height % rows !== 0
  ) {
    return null;
  }
  return { cols, rows };
}

export function createSessionRouter(ctx: ServerContext): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      activeSessions: ctx.sessionStore.getActiveSessionCount(),
      blockedIps: ctx.botGuard.getBlockedCount(),
    });
  });

  router.get('/assets', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      assets: ctx.assets.listAssets(),
    });
  });

  router.post('/session/init', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, noimageindex');

    const ip = extractClientIp(req);
    const userAgent = req.get('user-agent') ?? '';
    const body = (req.body ?? {}) as SessionInitRequestBody;
    const clientSignals = parseClientSignals(body.clientSignals);

    const risk = ctx.botGuard.evaluateRisk({ ip, userAgent, clientSignals });
    if (risk.blocked) {
      res.status(403).json({
        error: 'Access denied: IP flagged by anti-scraping honeypot',
        reasons: risk.reasons,
      });
      return;
    }

    if (!ctx.botGuard.consumeRateLimit(ip)) {
      res.status(429).json({ error: 'Rate limit exceeded' });
      return;
    }

    if (typeof body.assetId !== 'string' || body.assetId.trim().length === 0) {
      res.status(400).json({ error: 'assetId is required' });
      return;
    }

    const asset = ctx.assets.getAsset(body.assetId.trim());
    if (!asset) {
      res.status(404).json({ error: `Unknown assetId "${body.assetId}"` });
      return;
    }

    const tileGrid = parseTileGrid(body.tileGrid, asset.info.width, asset.info.height);
    if (!tileGrid) {
      res.status(400).json({
        error: `Invalid tileGrid for asset dimensions ${asset.info.width}x${asset.info.height}`,
      });
      return;
    }

    const safeMode = Boolean(body.safeMode);
    let mode: ProtectionMode = 'spatial-temporal-split';
    if (body.mode !== undefined) {
      if (typeof body.mode !== 'string' || !VALID_MODES.has(body.mode as ProtectionMode)) {
        res.status(400).json({ error: `Unsupported protection mode "${String(body.mode)}"` });
        return;
      }
      mode = body.mode as ProtectionMode;
    }
    if (safeMode) {
      mode = 'safe-static';
    }

    let requestedShareCount: 2 | 3 | 4 = 2;
    if (body.shareCount !== undefined) {
      if (body.shareCount !== 2 && body.shareCount !== 3 && body.shareCount !== 4) {
        res.status(400).json({ error: 'shareCount must be 2, 3, or 4' });
        return;
      }
      requestedShareCount = body.shareCount;
    }

    const alphaL =
      safeMode || mode === 'safe-static' || mode === 'drm-loop' || mode === 'chromatic-metamer'
        ? 0
        : typeof body.alphaL === 'number' && Number.isFinite(body.alphaL)
          ? clamp(body.alphaL, 0, 1)
          : 0.35;

    const alphaC =
      safeMode || mode === 'safe-static' || mode === 'drm-loop'
        ? 0
        : typeof body.alphaC === 'number' && Number.isFinite(body.alphaC)
          ? clamp(body.alphaC, 0, 1)
          : 0.85;

    const epsilon =
      typeof body.epsilon === 'number' && Number.isFinite(body.epsilon)
        ? clamp(body.epsilon, 0, 0.45)
        : 0.06;

    const watermarkText =
      typeof body.watermarkText === 'string' && body.watermarkText.trim().length > 0
        ? body.watermarkText.trim().slice(0, 64)
        : undefined;

    const watermarkStrength =
      typeof body.watermarkStrength === 'number' && Number.isFinite(body.watermarkStrength)
        ? clamp(body.watermarkStrength, 0, 1)
        : undefined;

    const redFlashGuard =
      body.redFlashGuard !== undefined ? Boolean(body.redFlashGuard) : true;
    const supportsCompression = body.supportsCompression === true;

    const effectiveShareCount =
      mode === 'safe-static' || mode === 'drm-loop'
        ? 1
        : mode === 'zero-leakage-crypto'
          ? requestedShareCount
          : 2;

    const config: ShareConfig = {
      mode,
      shareCount: requestedShareCount,
      alphaL,
      alphaC,
      epsilon,
      tileGrid,
      safeMode,
      redFlashGuard,
      ...(watermarkText !== undefined ? { watermarkText } : {}),
      ...(watermarkStrength !== undefined ? { watermarkStrength } : {}),
      ...(typeof body.attentionLock === 'boolean' ? { attentionLock: body.attentionLock } : {}),
      ...(typeof body.touchHoldReveal === 'boolean' ? { touchHoldReveal: body.touchHoldReveal } : {}),
      ...(typeof body.apertureEnabled === 'boolean' ? { apertureEnabled: body.apertureEnabled } : {}),
      ...(typeof body.apertureRadius === 'number' && Number.isFinite(body.apertureRadius)
        ? { apertureRadius: clamp(body.apertureRadius, 0.05, 1) }
        : {}),
      ...(typeof body.randomizedPhase === 'boolean' ? { randomizedPhase: body.randomizedPhase } : {}),
    };

    const session = ctx.sessionStore.createSession({
      assetId: asset.info.id,
      width: asset.info.width,
      height: asset.info.height,
      config,
      effectiveShareCount,
      supportsCompression,
      client: { ip, userAgent },
      riskScore: risk.score,
    });

    // Pre-warm LRU share cache so WS / HTTP chunk requests hit O(1) cache immediately
    // and SessionInitResponse exposes accurate serverSplitMs.
    const prepared = ctx.getPreparedAsset(session);

    const isHttps = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
    const httpProto = isHttps ? 'https' : 'http';
    const wsProto = isHttps ? 'wss' : 'ws';
    const host = req.get('host') ?? '127.0.0.1:3001';
    const encodedToken = encodeURIComponent(session.token);
    const encodedAssetId = encodeURIComponent(asset.info.id);

    const response: SessionInitResponse = {
      sessionToken: session.token,
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
      wsUrl: `${wsProto}://${host}/ws/stream?token=${encodedToken}`,
      fallbackChunkUrl: `${httpProto}://${host}/api/stream/${encodedAssetId}`,
      drmLoopUrl: `${httpProto}://${host}/api/drm/${encodedAssetId}/loop.mp4?token=${encodedToken}`,
      drmLicenseUrl: `${httpProto}://${host}/api/drm/clearkey/license`,
      forensicTag: session.forensicTag,
      tileGrid: session.config.tileGrid,
      shareCount: session.effectiveShareCount,
      width: session.width,
      height: session.height,
      supportsCompression: session.supportsCompression,
      ...(prepared !== undefined ? { serverSplitMs: prepared.serverSplitMs } : {}),
    };

    res.status(200).json(response);
  });

  router.post('/telemetry', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, noimageindex');

    const ip = extractClientIp(req);
    if (ctx.botGuard.isBlocked(ip)) {
      res.status(403).json({ error: 'Blocked IP' });
      return;
    }

    const verification = verifyRequestSession(req, ctx);
    if (!verification.valid || !verification.session) {
      res.status(401).json({ error: verification.reason ?? 'Unauthorized' });
      return;
    }

    const body = (req.body ?? {}) as Partial<TamperEvent>;
    if (typeof body.type !== 'string' || !VALID_TAMPER_TYPES.has(body.type as TamperEventType)) {
      res.status(400).json({ error: 'Invalid TamperEvent type' });
      return;
    }

    const event: TamperEvent = {
      type: body.type as TamperEventType,
      timestamp:
        typeof body.timestamp === 'number' && Number.isFinite(body.timestamp)
          ? body.timestamp
          : Date.now(),
      ...(typeof body.detail === 'string' ? { detail: body.detail.slice(0, 256) } : {}),
    };

    const result = ctx.sessionStore.recordTamper(verification.session.sessionId, event);
    res.status(200).json({
      ok: true,
      revoked: result.revoked,
      tamperCount: result.tamperCount,
    });
  });

  return router;
}
