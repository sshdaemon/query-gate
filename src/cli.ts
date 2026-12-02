import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, type Config } from './core/config.js';
import { propose, ProposeError, type ProposeItem } from './core/propose.js';
import { Store, type SqlSource } from './core/store.js';

const USAGE = `query-gate: run SQL only after a person approves it.

  query-gate ui [--config <file>] [--dev]
      Start the page at http://localhost:<ui.port>. Only the page connects to a database.
      --dev (from a checkout: npm run dev -- ui --dev) reads the page's files from the sources
      on every load; otherwise they are read once, at startup.

  query-gate propose [--config <file>] (--file <a.sql> ... | --sql <statement>)
      [--title <t>] [--connection <name>] [--batch <id> | --batch-title <t>]
      [--purpose <p>] [--means <m>] [--source captured|draft] [--tag <t> ...]
      Queue queries for approval. Several --file make one batch, in order. A file may start with
      "-- title:", "-- purpose:" and "-- means:" lines.

  query-gate list [--config <file>]
      Show what is waiting.

  query-gate mcp [--config <file>]
      Serve the agent's tools (MCP, over stdio). It reads and writes the queue only: it has no
      database driver and can't run anything.

  query-gate doctor [--config <file>]
      Check the install, the config and the machine.
`;

const openStore = (config: Config) => new Store(join(config.dataDir, 'history.sqlite'));

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      config: { type: 'string' },
      dev: { type: 'boolean' },
      file: { type: 'string', multiple: true },
      sql: { type: 'string' },
      title: { type: 'string' },
      connection: { type: 'string' },
      batch: { type: 'string' },
      'batch-title': { type: 'string' },
      purpose: { type: 'string' },
      means: { type: 'string' },
      source: { type: 'string' },
      tag: { type: 'string', multiple: true },
    },
    allowPositionals: false,
  });

  switch (command) {
    case 'ui':
      return await ui(loadConfig(values.config), values.dev === true);
    case 'mcp': {
      // Only the queue's code: the page server and the database driver never load in here.
      const { runMcp } = await import('./mcp/main.js');
      return await runMcp(loadConfig(values.config));
    }
    case 'doctor': {
      const { doctor } = await import('./doctor.js');
      return doctor(values.config);
    }
    case 'propose': {
      const config = loadConfig(values.config);
      const items = proposeItems(values);
      const store = openStore(config);
      try {
        const res = propose(store, config, {
          batchId: values.batch === undefined ? undefined : Number(values.batch),
          batchTitle: values['batch-title'],
          origin: { tool: 'cli' },
          requests: items,
        });
        console.log(`batch ${res.batchId}: ${res.requestIds.map(id => `query ${id}`).join(', ')}`);
        console.log(`Waiting for approval at http://localhost:${config.ui.port}/`);
        return 0;
      } finally {
        store.close();
      }
    }
    case 'list': {
      const config = loadConfig(values.config);
      const store = openStore(config);
      try {
        const batches = store.openBatches();
        if (batches.length === 0) console.log('Nothing is waiting.');
        for (const b of batches) {
          console.log(`batch ${b.id}: ${b.title}`);
          for (const r of store.batchRequests(b.id))
            console.log(`  ${r.seq}. [${r.status}] query ${r.id}: ${r.title}`);
        }
        return 0;
      } finally {
        store.close();
      }
    }
    default:
      console.log(USAGE);
      return command === undefined || command === 'help' || command === '--help' ? 0 : 1;
  }
}

function proposeItems(values: Record<string, unknown>): ProposeItem[] {
  const common = {
    connection: values.connection as string | undefined,
    purpose: values.purpose as string | undefined,
    means: values.means as string | undefined,
    source: values.source as SqlSource | undefined,
    tags: values.tag as string[] | undefined,
  };
  const files = (values.file as string[] | undefined) ?? [];
  if (values.sql !== undefined) {
    if (files.length > 0) throw new ProposeError('Use --file or --sql, not both.');
    return [
      {
        ...common,
        sql: values.sql as string,
        title: (values.title as string | undefined) ?? 'Query',
      },
    ];
  }
  if (files.length === 0) throw new ProposeError('Give --file <a.sql> or --sql <statement>.');
  return files.map(file => {
    const text = readFileSync(file, 'utf8');
    const header = (key: string) =>
      text.match(new RegExp(`^--\\s*${key}:\\s*(.+)$`, 'mi'))?.[1]?.trim();
    return {
      ...common,
      sql: text,
      title:
        (files.length === 1 ? (values.title as string | undefined) : undefined) ??
        header('title') ??
        basename(file),
      purpose: common.purpose ?? header('purpose'),
      means: common.means ?? header('means'),
    };
  });
}

async function ui(config: Config, dev: boolean): Promise<number> {
  if (dev && !existsSync(new URL('./ui/client/main.ts', import.meta.url))) {
    console.error(
      'query-gate: --dev needs the sources. In a checkout, run: npm run dev -- ui --dev',
    );
    return 1;
  }
  // Loaded here, so the other commands never load the database driver.
  const { debuggerRisk } = await import('./ui/debug-risk.js');
  const { MysqlRunner } = await import('./ui/runner.js');
  const { buildServer } = await import('./ui/server.js');
  const risk = debuggerRisk();
  if (risk) {
    console.error(`query-gate: refusing to start the page server: ${risk}.`);
    return 1;
  }
  const store = openStore(config);
  const interrupted = store.failInterrupted();
  if (interrupted > 0)
    console.log(
      `Marked ${interrupted} query(ies) left running by an earlier page server as failed.`,
    );
  // Result rows hold production data: kept for the retention period, then only the summary stays.
  const prune = () => {
    try {
      const cutoff = new Date(Date.now() - config.retention.rowsDays * 86_400_000);
      const n = store.pruneRows(cutoff);
      if (n > 0)
        console.log(
          `Dropped the rows of ${n} run(s) older than ${config.retention.rowsDays} days.`,
        );
    } catch (err) {
      // A busy or broken store mustn't end the page server: the next pass tries again.
      console.error(`query-gate: couldn't drop old result rows: ${(err as Error).message}`);
    }
  };
  prune();
  setInterval(prune, 6 * 3_600_000).unref();
  const runner = new MysqlRunner(config);
  const app = buildServer({ config, store, runner, devBundle: dev });
  await app.listen({ host: '127.0.0.1', port: config.ui.port });
  console.log(`query-gate: open http://localhost:${config.ui.port}/`);
  const shutdown = async () => {
    await runner.stop();
    await app.close();
    store.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  return new Promise(() => {}); // runs until stopped
}

// Everything query-gate writes (results, the key file, the tunnel log) is the owner's alone.
process.umask(0o077);

try {
  const code = await main(process.argv.slice(2));
  if (code !== 0) process.exit(code);
} catch (err) {
  const e = err as Error;
  console.error(e instanceof ProposeError ? e.message : `query-gate: ${e.message}`);
  process.exit(1);
}
