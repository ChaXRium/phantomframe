import { Router } from 'express';
import { ServerContext, extractClientIp } from '../server-context.js';

export function createDecoyRouter(ctx: ServerContext): Router {
  const router = Router();

  const sendDecoyPng = (
    res: Parameters<Parameters<Router['get']>[1]>[1],
    extraHeader?: [string, string],
  ): void => {
    const decoyPng = ctx.assets.getDecoyPng();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, noimageindex');
    res.setHeader('X-PhantomFrame-Decoy', 'true');
    if (extraHeader) {
      res.setHeader(extraHeader[0], extraHeader[1]);
    }
    res.status(200).send(decoyPng);
  };

  // Never serves real imagery — always returns the bold anti-scraping decoy graphic PNG.
  router.get('/decoy/:assetId.png', (_req, res) => {
    sendDecoyPng(res);
  });

  // Honeypot trap endpoint: flags caller IP as a scraper in BotGuard and serves decoy PNG.
  router.get('/honeypot/:token.png', (req, res) => {
    const ip = extractClientIp(req);
    const userAgent = req.get('user-agent') ?? '';
    ctx.botGuard.flagHoneypot(ip, req.params.token, userAgent);
    sendDecoyPng(res, ['X-PhantomFrame-Honeypot', 'triggered']);
  });

  return router;
}
