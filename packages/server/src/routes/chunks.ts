import { Router } from 'express';
import { applyStreamMask } from '@phantomframe/shared';
import {
  ServerContext,
  extractClientIp,
  verifyRequestSession,
} from '../server-context.js';

export function createChunksRouter(ctx: ServerContext): Router {
  const router = Router();

  const requireAuthorizedStream = (
    req: Parameters<Parameters<Router['get']>[1]>[0],
    res: Parameters<Parameters<Router['get']>[1]>[1],
  ) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, noimageindex');

    const ip = extractClientIp(req);
    if (ctx.botGuard.isBlocked(ip)) {
      res.status(403).json({ error: 'Access denied: blocked IP' });
      return null;
    }
    if (!ctx.botGuard.consumeRateLimit(ip)) {
      res.status(429).json({ error: 'Rate limit exceeded' });
      return null;
    }

    const verification = verifyRequestSession(req, ctx);
    if (!verification.valid || !verification.session) {
      res.status(401).json({ error: verification.reason ?? 'Unauthorized' });
      return null;
    }

    const session = verification.session;
    if (session.assetId !== req.params.assetId) {
      res.status(403).json({ error: 'Session token is not authorized for this asset' });
      return null;
    }

    const prepared = ctx.getPreparedAsset(session);
    if (!prepared) {
      res.status(404).json({ error: `Asset "${session.assetId}" not found` });
      return null;
    }

    return { session, prepared };
  };

  router.get('/stream/:assetId/lut', (req, res) => {
    const auth = requireAuthorizedStream(req, res);
    if (!auth) return;

    const { session, prepared } = auth;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Tile-Cols', String(prepared.tileGrid.cols));
    res.setHeader('X-Tile-Rows', String(prepared.tileGrid.rows));
    res.setHeader('X-Stream-Seed', String(session.streamSeed));
    res.setHeader('X-PhantomFrame-Epoch', String(session.epoch));
    res.status(200).send(Buffer.from(prepared.tileLutRgba));
  });

  router.get('/stream/:assetId/chunk/:index', (req, res) => {
    const auth = requireAuthorizedStream(req, res);
    if (!auth) return;

    const { session, prepared } = auth;
    const index = Number.parseInt(req.params.index, 10);
    if (
      !Number.isInteger(index) ||
      String(index) !== req.params.index ||
      index < 0 ||
      index >= prepared.scrambledShares.length
    ) {
      res.status(404).json({
        error: `Share index "${req.params.index}" out of range (0..${prepared.scrambledShares.length - 1})`,
      });
      return;
    }

    const maskSeed = (session.streamSeed ^ (index + 1)) >>> 0;
    const masked = applyStreamMask(prepared.scrambledShares[index], maskSeed);

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Share-Index', String(index));
    res.setHeader('X-Share-Count', String(prepared.shareCount));
    res.setHeader('X-Width', String(prepared.width));
    res.setHeader('X-Height', String(prepared.height));
    res.setHeader('X-Stream-Seed', String(session.streamSeed));
    res.setHeader('X-PhantomFrame-Epoch', String(session.epoch));
    res.status(200).send(Buffer.from(masked));
  });

  router.get('/stream/:assetId/watermark', (req, res) => {
    const auth = requireAuthorizedStream(req, res);
    if (!auth) return;

    const { session, prepared } = auth;
    const wmSeed = (session.streamSeed ^ 0x574d) >>> 0;
    const masked = applyStreamMask(prepared.watermarkRgba, wmSeed);

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Width', String(prepared.width));
    res.setHeader('X-Height', String(prepared.height));
    res.setHeader('X-Stream-Seed', String(session.streamSeed));
    res.setHeader('X-PhantomFrame-Epoch', String(session.epoch));
    res.status(200).send(Buffer.from(masked));
  });

  return router;
}
