import express, { Router } from 'express';
import { base64UrlToBytes } from '@phantomframe/shared';
import {
  buildClearKeyLicensePayload,
  createEncryptedLoopFmp4,
  parseClearKeyChallenge,
} from '@phantomframe/drm';
import {
  ServerContext,
  extractClientIp,
  verifyRequestSession,
} from '../server-context.js';

const textEncoder = new TextEncoder();

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function createDrmLicenseRouter(ctx: ServerContext): Router {
  const router = Router();

  router.get('/drm/:assetId/loop.mp4', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, noimageindex');

    const ip = extractClientIp(req);
    if (ctx.botGuard.isBlocked(ip)) {
      res.status(403).json({ error: 'Access denied: blocked IP' });
      return;
    }

    const verification = verifyRequestSession(req, ctx);
    if (!verification.valid || !verification.session) {
      res.status(401).json({ error: verification.reason ?? 'Unauthorized' });
      return;
    }

    const session = verification.session;
    if (session.assetId !== req.params.assetId) {
      res.status(403).json({ error: 'Session token is not authorized for this asset' });
      return;
    }

    let cached = ctx.getCachedDrmLoop(session.sessionId);
    if (!cached) {
      const fmp4 = createEncryptedLoopFmp4({
        kid: session.drmKid,
        key: session.drmKey,
        width: session.width,
        height: session.height,
        durationMs: 2000,
      });
      cached = { combined: fmp4.combined, kidHex: fmp4.kidHex };
      ctx.setCachedDrmLoop(session.sessionId, cached);
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('X-PhantomFrame-Kid', cached.kidHex);
    res.status(200).send(Buffer.from(cached.combined));
  });

  router.post(
    '/drm/clearkey/license',
    express.raw({ type: ['application/octet-stream', 'application/cenc+json'], limit: '64kb' }),
    (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Robots-Tag', 'noindex, noimageindex');

      const ip = extractClientIp(req);
      if (ctx.botGuard.isBlocked(ip)) {
        res.status(403).json({ error: 'Access denied: blocked IP' });
        return;
      }

      const verification = verifyRequestSession(req, ctx);
      if (!verification.valid || !verification.session) {
        res.status(401).json({ error: verification.reason ?? 'Unauthorized' });
        return;
      }

      const session = verification.session;

      let challengeBytes: Uint8Array;
      if (Buffer.isBuffer(req.body)) {
        challengeBytes = new Uint8Array(
          req.body.buffer,
          req.body.byteOffset,
          req.body.byteLength,
        );
      } else if (req.body instanceof Uint8Array) {
        challengeBytes = req.body;
      } else if (typeof req.body === 'string') {
        challengeBytes = textEncoder.encode(req.body);
      } else if (typeof req.body === 'object' && req.body !== null) {
        challengeBytes = textEncoder.encode(JSON.stringify(req.body));
      } else {
        res.status(400).json({ error: 'Missing ClearKey license challenge body' });
        return;
      }

      let challenge;
      try {
        challenge = parseClearKeyChallenge(challengeBytes);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Invalid ClearKey challenge',
        });
        return;
      }

      if (challenge.kids.length === 0) {
        res.status(400).json({ error: 'ClearKey challenge contains no key IDs' });
        return;
      }

      let matchedSessionKid = false;
      for (const kidStr of challenge.kids) {
        let decodedKid: Uint8Array;
        try {
          decodedKid = base64UrlToBytes(kidStr);
        } catch {
          res.status(400).json({ error: `Invalid base64url kid: "${kidStr}"` });
          return;
        }
        if (bytesEqual(decodedKid, session.drmKid)) {
          matchedSessionKid = true;
        } else {
          res.status(403).json({ error: 'Requested key ID does not match active session KID' });
          return;
        }
      }

      if (!matchedSessionKid) {
        res.status(403).json({ error: 'Requested key ID does not match active session KID' });
        return;
      }

      const licensePayload = buildClearKeyLicensePayload([
        { kid: session.drmKid, key: session.drmKey },
      ]);

      res.setHeader('Content-Type', 'application/json');
      res.status(200).send(Buffer.from(licensePayload));
    },
  );

  return router;
}
