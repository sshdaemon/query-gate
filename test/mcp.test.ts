// The agent's side, through the built `query-gate mcp` command and a real MCP client. The page's
// side is played by writing to the store directly, as the page server would.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Store } from '../src/core/store.js';

const ROOT = join(import.meta.dirname, '..');

type Answer = { isError?: boolean; content: { type: string; text: string }[] };

describe('query-gate mcp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qg-mcp-'));
  const configPath = join(dir, 'config.json');
  const record = join(dir, 'imports.txt');
  writeFileSync(
    configPath,
    JSON.stringify({
      connections: { main: { host: '127.0.0.1', port: 3307, user: 'u', database: 'd' } },
      ui: { port: 4492 },
      dataDir: join(dir, 'data'),
    }),
  );
  writeFileSync(record, '');
  const client = new Client({ name: 'test', version: '0.0.0' });
  let store: Store;
  // Stands in for the page server, so tools can see the page is up.
  let pageServer: Server;

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as Answer;
    const text = res.content[0]?.text ?? '';
    return { error: res.isError === true, text, data: res.isError ? undefined : tryJson(text) };
  };

  /** What the page server does when the person confirms a query and it finishes. */
  const finish = (id: number, rows: unknown[][], columns = ['n']) => {
    store.markRunning(id, store.mustGetRequest(id).sql);
    store.recordRun(id, new Date().toISOString(), {
      status: 'done',
      error: null,
      columns,
      rows,
      rowCount: rows.length,
      truncated: false,
      durationMs: 12,
      rowsExamined: 345,
      rowsSent: rows.length,
    });
  };

  before(async () => {
    pageServer = createServer((_req, res) => res.end());
    await new Promise<void>(resolve => pageServer.listen(4492, resolve));
    const { NODE_OPTIONS: _, ...env } = process.env;
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          '--import',
          join(ROOT, 'test', 'fixtures', 'record-imports.mjs'),
          join(ROOT, 'dist', 'cli.js'),
          'mcp',
          '--config',
          configPath,
        ],
        cwd: ROOT,
        stderr: 'ignore',
        env: { ...(env as Record<string, string>), RECORD_FILE: record },
      }),
    );
    store = new Store(join(dir, 'data', 'history.sqlite'));
  });

  after(async () => {
    await client.close();
    store.close();
    pageServer.close(() => {});
  });

  it('offers the tools, none of which runs anything', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).toSorted(), [
      'get_result',
      'list',
      'propose',
      'render',
      'search_history',
      'update',
      'wait_result',
      'withdraw',
    ]);
  });

  it('queues a batch in order, and refuses the whole batch over one bad query', async () => {
    const bad = await call('propose', {
      requests: [
        { sql: 'SELECT 1', title: 'ok' },
        { sql: 'DELETE FROM t', title: 'bad' },
      ],
    });
    assert.equal(bad.error, true);
    assert.match(bad.text, /#2 \(bad\)/);
    const res = await call('propose', {
      batch_title: 'large accounts',
      origin: { tool: 'review', ticket: 'T-1' },
      requests: [
        {
          sql: 'SELECT COUNT(*) AS n FROM orders',
          title: 'orders',
          purpose: 'How many orders',
          tags: ['sizes'],
        },
        {
          sql: 'EXPLAIN FORMAT=TREE SELECT * FROM orders WHERE id = 1',
          title: 'plan',
          source: 'draft',
        },
      ],
    });
    const { batchId, requestIds, page } = res.data as {
      batchId: number;
      requestIds: number[];
      page: string;
    };
    assert.equal(requestIds.length, 2);
    assert.equal(page, 'http://localhost:4492/');
    assert.deepEqual(
      store.batchRequests(batchId).map(r => r.title),
      ['orders', 'plan'],
    );
  });

  it('waits until the person runs a query, then returns its result', async () => {
    const [first, second] = store.listRequests({ origin: 'T-1' }, 10).toReversed();
    const waiting = call('wait_result', { batch_id: first!.batchId, timeout_seconds: 20 });
    setTimeout(() => finish(first!.id, [[42]]), 300);
    const res = (await waiting).data as {
      changed: { id: number; result: { data: unknown[][]; rowsExamined: number } }[];
      stillOpen: { id: number }[];
    };
    assert.deepEqual(
      res.changed.map(c => c.id),
      [first!.id],
    );
    assert.deepEqual(res.changed[0]!.result.data, [[42]]);
    assert.equal(res.changed[0]!.result.rowsExamined, 345);
    assert.deepEqual(
      res.stillOpen.map(r => r.id),
      [second!.id],
    );
  });

  it("returns on the person's comment, and says what is still waiting on timeout", async () => {
    const [, second] = store.listRequests({ origin: 'T-1' }, 10).toReversed();
    const waiting = call('wait_result', { ids: [second!.id], timeout_seconds: 20 });
    setTimeout(() => store.setComment(second!.id, 'use the replica index first'), 300);
    const res = (await waiting).data as { changed: { comment: string }[] };
    assert.equal(res.changed[0]!.comment, 'use the replica index first');
    const idle = (await call('wait_result', { ids: [second!.id], timeout_seconds: 1 })).data as {
      status: string;
    };
    assert.equal(idle.status, 'still waiting');
  });

  it('reports a result written after the query started, and one written between two waits', async () => {
    const res = (
      await call('propose', {
        batch_title: 'two steps',
        requests: [
          { sql: 'SELECT 1 AS n', title: 'first' },
          { sql: 'SELECT 2 AS n', title: 'second' },
        ],
      })
    ).data as { batchId: number; requestIds: number[] };
    const [q1, q2] = res.requestIds as [number, number];
    const recordDone = (id: number, n: number) =>
      store.recordRun(id, new Date().toISOString(), {
        status: 'done',
        error: null,
        columns: ['n'],
        rows: [[n]],
        rowCount: 1,
        truncated: false,
        durationMs: 5,
        rowsExamined: 1,
        rowsSent: 1,
      });
    // As the page writes it: running first, the result later, in separate commits.
    const waiting = call('wait_result', { batch_id: res.batchId, timeout_seconds: 20 });
    setTimeout(() => store.markRunning(q1, store.mustGetRequest(q1).sql), 200);
    setTimeout(() => recordDone(q1, 1), 1200);
    const first = (await waiting).data as {
      changed: { id: number; result: { data: unknown[][] } | null }[];
    };
    assert.deepEqual(
      first.changed.map(c => c.id),
      [q1],
    );
    assert.deepEqual(first.changed[0]!.result?.data, [[1]]);
    // The next query runs and finishes while the agent is still reading.
    store.markRunning(q2, store.mustGetRequest(q2).sql);
    recordDone(q2, 2);
    const second = (await call('wait_result', { batch_id: res.batchId, timeout_seconds: 5 }))
      .data as {
      changed: { id: number; result: { data: unknown[][] } | null }[];
    };
    assert.deepEqual(
      second.changed.map(c => c.id),
      [q2],
    );
    assert.deepEqual(second.changed[0]!.result?.data, [[2]]);
    // Nothing open, nothing new: answers at once with nothing changed.
    const third = (await call('wait_result', { batch_id: res.batchId, timeout_seconds: 5 }))
      .data as {
      changed: unknown[];
      stillOpen: unknown[];
    };
    assert.deepEqual([third.changed, third.stillOpen], [[], []]);
  });

  it('still reports a result that landed after a wait was cancelled', async () => {
    const res = (
      await call('propose', {
        batch_title: 'cancelled wait',
        requests: [
          { sql: 'SELECT 3 AS n', title: 'one' },
          { sql: 'SELECT 4 AS n', title: 'two' },
        ],
      })
    ).data as { batchId: number; requestIds: number[] };
    const [q1] = res.requestIds as [number, number];
    const abort = new AbortController();
    const cancelled = client.callTool(
      { name: 'wait_result', arguments: { batch_id: res.batchId, timeout_seconds: 30 } },
      { signal: abort.signal },
    );
    setTimeout(() => abort.abort(), 200);
    await assert.rejects(cancelled);
    finish(q1, [[3]]);
    // Give a wait that kept running in the background time to see it.
    await new Promise(resolve => setTimeout(resolve, 1000));
    const next = (await call('wait_result', { batch_id: res.batchId, timeout_seconds: 5 }))
      .data as {
      changed: { id: number }[];
    };
    assert.deepEqual(
      next.changed.map(c => c.id),
      [q1],
    );
  });

  it("reports the person's answer without a run as news", async () => {
    const res = (
      await call('propose', {
        requests: [{ sql: 'SELECT 5 AS n', title: 'assumed', means: 'any: real' }],
      })
    ).data as { batchId: number; requestIds: number[] };
    const id = res.requestIds[0]!;
    const waiting = call('wait_result', { batch_id: res.batchId, timeout_seconds: 20 });
    setTimeout(() => store.skip(id, 'assume-real'), 300);
    const answer = (await waiting).data as {
      changed: { id: number; status: string; outcome: string }[];
    };
    assert.deepEqual(
      answer.changed.map(c => [c.id, c.status, c.outcome]),
      [[id, 'skipped', 'assume-real']],
    );
  });

  it('does not report again what get_result already returned', async () => {
    const res = (
      await call('propose', { requests: [{ sql: 'SELECT 6 AS n', title: 'read first' }] })
    ).data as { batchId: number; requestIds: number[] };
    const id = res.requestIds[0]!;
    store.setComment(id, 'check the index first');
    const got = (await call('get_result', { id })).data as { comment: string };
    assert.equal(got.comment, 'check the index first');
    const idle = (await call('wait_result', { ids: [id], timeout_seconds: 1 })).data as {
      status: string;
    };
    assert.equal(idle.status, 'still waiting');
  });

  it('changes and withdraws only what is waiting', async () => {
    const [first, second] = store.listRequests({ origin: 'T-1' }, 10).toReversed();
    assert.equal((await call('update', { id: first!.id, sql: 'SELECT 2' })).error, true); // already ran
    const updated = (await call('update', { id: second!.id, sql: 'EXPLAIN SELECT 2' })).data as {
      sql: string;
    };
    assert.equal(updated.sql, 'EXPLAIN SELECT 2');
    assert.equal((await call('update', { id: second!.id, sql: 'DROP TABLE t' })).error, true);
    const w = (await call('withdraw', { batch_id: second!.batchId })).data as {
      withdrawn: number[];
    };
    assert.deepEqual(w.withdrawn, [second!.id]);
  });

  it('reads results, lists and searches the history', async () => {
    const [first] = store.listRequests({ origin: 'T-1' }, 10).toReversed();
    const got = (await call('get_result', { id: first!.id })).data as {
      result: { columns: string[] };
    };
    assert.deepEqual(got.result.columns, ['n']);
    const listed = (await call('list', { origin: 'T-1' })).data as { id: number }[];
    assert.equal(listed.length, 2);
    const found = (await call('search_history', { text: 'sizes orders' })).data as { id: number }[];
    assert.deepEqual(
      found.map(f => f.id),
      [first!.id],
    );
    assert.deepEqual((await call('search_history', { text: 'nothing-like-this' })).data, []);
  });

  it('renders text for elsewhere without rows', async () => {
    const [first] = store.listRequests({ origin: 'T-1' }, 10).toReversed();
    const summary = (await call('render', { id: first!.id, kind: 'summary' })).text;
    assert.match(summary, /\*\*orders\*\* \(main, \d{4}-\d{2}-\d{2}\): ran/);
    assert.match(summary, /n = 42/);
    const fact = (await call('render', { id: first!.id, kind: 'fact' })).text;
    assert.match(
      fact,
      /^\| \d{4}-\d{2}-\d{2} \| How many orders \| n = 42, 345 rows examined \| T-1 \|$/,
    );
  });

  it('never renders a text value, only numbers', async () => {
    const res = (
      await call('propose', {
        requests: [{ sql: 'SELECT email FROM users WHERE id = 1', title: 'one email' }],
      })
    ).data as { requestIds: number[] };
    const id = res.requestIds[0]!;
    finish(id, [['someone@example.com']], ['email']);
    const summary = (await call('render', { id, kind: 'summary' })).text;
    const fact = (await call('render', { id, kind: 'fact' })).text;
    assert.ok(!summary.includes('someone@example.com') && !fact.includes('someone@example.com'));
    assert.match(fact, /1 rows, 345 rows examined/);
  });

  it('still renders a count after its rows were dropped', async () => {
    const res = (
      await call('propose', {
        requests: [{ sql: 'SELECT COUNT(id) AS n FROM t', title: 'kept count' }],
      })
    ).data as { requestIds: number[] };
    const id = res.requestIds[0]!;
    finish(id, [[7]]);
    store.pruneRows(new Date(Date.now() + 1000));
    assert.match(
      (await call('render', { id, kind: 'fact' })).text,
      /\| n = 7, 345 rows examined \|/,
    );
    const got = (await call('get_result', { id })).data as {
      lastRun: { rowsDropped?: string; value?: string };
    };
    assert.ok(got.lastRun.rowsDropped);
    assert.equal(got.lastRun.value, 'n = 7');
    const found = (await call('search_history', { text: 'kept count' })).data as {
      lastRun: { value?: string };
    }[];
    assert.equal(found[0]!.lastRun.value, 'n = 7');
  });

  it('warns about a query without refusing it', async () => {
    const res = (
      await call('propose', {
        requests: [{ sql: 'SELECT * FROM t WHERE id = 1', title: 'every column' }],
      })
    ).data as { requestIds: number[]; warnings: { id: number; warnings: string[] }[] };
    assert.equal(res.requestIds.length, 1);
    assert.deepEqual(
      res.warnings.map(w => w.id),
      res.requestIds,
    );
    assert.match(res.warnings[0]!.warnings[0]!, /SELECT \*/);
  });

  it('never loads the database driver or the page server', () => {
    const loaded = readFileSync(record, 'utf8');
    assert.match(loaded, /dist\/mcp\/server\.js/); // the recorder saw the MCP side load
    for (const forbidden of [
      '/mysql2/',
      '/dist/ui/runner.js',
      '/dist/ui/server.js',
      '/dist/ui/credential.js',
    ]) {
      assert.ok(!loaded.includes(forbidden), `${forbidden} was loaded`);
    }
  });

  it("says when the page isn't running, instead of waiting for nobody", async () => {
    await new Promise(resolve => pageServer.close(resolve));

    const res = (await call('propose', { requests: [{ sql: 'SELECT 9 AS n', title: 'nine' }] }))
      .data as { batchId: number; pageRunning: boolean; next: string };
    const startedAt = Date.now();
    const wait = (await call('wait_result', { batch_id: res.batchId, timeout_seconds: 20 }))
      .data as { status: string; next: string };

    assert.equal(res.pageRunning, false);
    assert.match(res.next, /query-gate ui/);
    assert.equal(wait.status, 'page not running');
    assert.match(wait.next, /query-gate ui/);
    assert.ok(Date.now() - startedAt < 5000, 'wait_result waited although the page is down');
  });
});

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
