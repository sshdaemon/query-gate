import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { join } from 'node:path';
import type { Config } from '../core/config.js';
import { Store } from '../core/store.js';
import { buildMcpServer } from './server.js';

/** Serves the agent's tools over stdio until the client goes away. */
export async function runMcp(config: Config): Promise<number> {
  const store = new Store(join(config.dataDir, 'history.sqlite'));
  const handle = serveStdio(() => buildMcpServer(config, store), {
    onerror: e => console.error('[query-gate]', e),
  });
  process.on('unhandledRejection', reason =>
    console.error('[query-gate] unhandled rejection:', reason),
  );
  await new Promise<void>(resolve => {
    let done = false;
    const shutdown = () => {
      if (done) return;
      done = true;
      void handle.close().finally(resolve);
    };
    process.stdin.on('end', shutdown);
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  store.close();
  return 0;
}
