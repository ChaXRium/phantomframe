import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import type { WebSocketServer } from 'ws';
import { AssetRegistry } from './sample-assets.js';
import { BotGuard, type BotGuardOptions } from './bot-guard.js';
import { SessionStore } from './session-store.js';
import { ServerContext } from './server-context.js';
import { attachWsStreamer } from './ws-streamer.js';
import { createSessionRouter } from './routes/session.js';
import { createChunksRouter } from './routes/chunks.js';
import { createDrmLicenseRouter } from './routes/drm-license.js';
import { createDecoyRouter } from './routes/decoy.js';

export interface PhantomServerOptions {
  port?: number;
  host?: string;
  secret?: string;
  sessionTtlMs?: number;
  tamperThreshold?: number;
  allowedOrigins?: string[];
  botGuard?: BotGuardOptions;
}

export interface PhantomServerInstance {
  app: Express;
  server: http.Server;
  wss: WebSocketServer;
  sessionStore: SessionStore;
  botGuard: BotGuard;
  assets: AssetRegistry;
  rotateSessionEpoch(sessionId: string): boolean;
  start(): Promise<number>;
  stop(): Promise<void>;
  getPort(): number;
}

const LOCAL_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const EXPOSED_HEADERS = [
  'X-Tile-Cols',
  'X-Tile-Rows',
  'X-Stream-Seed',
  'X-Share-Index',
  'X-Share-Count',
  'X-Width',
  'X-Height',
  'X-PhantomFrame-Epoch',
  'X-PhantomFrame-Kid',
  'X-PhantomFrame-Decoy',
  'X-PhantomFrame-Honeypot',
  'X-Compressed',
  'X-Raw-Bytes',
  'X-Wire-Bytes',
  'X-Server-Split-Ms',
].join(', ');

export function createPhantomServer(opts?: PhantomServerOptions): PhantomServerInstance {
  const port = opts?.port ?? 3001;
  const host = opts?.host ?? '127.0.0.1';
  const allowedOriginSet = new Set(opts?.allowedOrigins ?? []);

  const assets = new AssetRegistry();
  const sessionStore = new SessionStore({
    secret: opts?.secret,
    ttlMs: opts?.sessionTtlMs ?? 120_000,
    tamperThreshold: opts?.tamperThreshold ?? 3,
  });
  const botGuard = new BotGuard(opts?.botGuard);
  const ctx = new ServerContext({ assets, sessionStore, botGuard });

  const app = express();
  app.disable('x-powered-by');

  // Security headers + clean localhost CORS on all responses
  app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'display-capture=()');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const origin = req.headers.origin;
    if (
      typeof origin === 'string' &&
      (LOCAL_ORIGIN_PATTERN.test(origin) || allowedOriginSet.has(origin))
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-PhantomFrame-Asset',
      );
      res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  });

  app.use(express.json({ limit: '256kb' }));

  // Crawler disallow policy
  app.get('/robots.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send('User-agent: *\nDisallow: /api/\nDisallow: /ws/\n');
  });

  // Mount modular API routers
  app.use('/api', createSessionRouter(ctx));
  app.use('/api', createChunksRouter(ctx));
  app.use('/api', createDrmLicenseRouter(ctx));
  app.use('/api', createDecoyRouter(ctx));

  const server = http.createServer(app);
  const wsStreamer = attachWsStreamer(server, ctx);

  let cleanupTimer: ReturnType<typeof setInterval> | null = null;
  let boundPort = port;

  const start = async (): Promise<number> => {
    if (server.listening) {
      return boundPort;
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo | null;
        if (addr && typeof addr.port === 'number') {
          boundPort = addr.port;
        }
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    cleanupTimer = setInterval(() => {
      sessionStore.cleanupExpired();
    }, 30_000);
    cleanupTimer.unref();

    return boundPort;
  };

  const stop = async (): Promise<void> => {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
    await wsStreamer.closeAll();
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  };

  const getPort = (): number => {
    if (server.listening) {
      const addr = server.address() as AddressInfo | null;
      if (addr && typeof addr.port === 'number') {
        return addr.port;
      }
    }
    return boundPort;
  };

  return {
    app,
    server,
    wss: wsStreamer.wss,
    sessionStore,
    botGuard,
    assets,
    rotateSessionEpoch: wsStreamer.rotateSessionEpoch,
    start,
    stop,
    getPort,
  };
}

export * from './sample-assets.js';
export * from './session-store.js';
export * from './tile-pipeline.js';
export * from './bot-guard.js';
export * from './ws-streamer.js';
export * from './server-context.js';
export { createSessionRouter } from './routes/session.js';
export { createChunksRouter } from './routes/chunks.js';
export { createDrmLicenseRouter } from './routes/drm-license.js';
export { createDecoyRouter } from './routes/decoy.js';
