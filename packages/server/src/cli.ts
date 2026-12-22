import { createPhantomServer } from './index.js';

const parsedPort = Number.parseInt(process.env.PORT ?? '3001', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 3001;
const host = process.env.HOST ?? '127.0.0.1';
const secret = process.env.PHANTOMFRAME_SECRET;

const phantom = createPhantomServer({
  port,
  host,
  ...(secret ? { secret } : {}),
});

async function main(): Promise<void> {
  const actualPort = await phantom.start();
  console.log(
    `[PhantomFrame Server] Listening on http://${host}:${actualPort} (WS: ws://${host}:${actualPort}/ws/stream)`,
  );
  console.log(
    `[PhantomFrame Server] Loaded ${phantom.assets.listAssets().length} protected sample assets`,
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[PhantomFrame Server] Received ${signal}, shutting down...`);
    await phantom.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

void main().catch((err) => {
  console.error('[PhantomFrame Server] Fatal startup error:', err);
  process.exit(1);
});
