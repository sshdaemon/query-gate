import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { parseConfig, type Config } from '../src/core/config.js';
import { propose, ProposeError, updateSql } from '../src/core/propose.js';
import { requestHash, Store } from '../src/core/store.js';

const TLS = { ca: '/dev/null', servername: 'db.example.com' };

const config: Config = parseConfig({
  connections: { main: { host: '127.0.0.1', port: 3306, user: 'u', database: 'd', tls: TLS } },
  dataDir: '/tmp/unused',
});

const done = {
  status: 'done' as const,
  error: null,
  columns: ['a'],
  rows: [[1]],
  rowCount: 1,
  truncated: false,
  durationMs: 3,
  rowsExamined: 1,
  rowsSent: 1,
};

describe('store and propose', () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(':memory:');
  });

  it('queues a batch in order, defaulting to the only connection', () => {
    const res = propose(store, config, {
      batchTitle: 'plan',
      requests: [
        { sql: 'SELECT 1', title: 'one' },
        { sql: 'EXPLAIN SELECT 2', title: 'two', source: 'draft' },
      ],
    });
    const reqs = store.batchRequests(res.batchId);
    assert.deepEqual(
      reqs.map(r => [r.seq, r.connection, r.source, r.status]),
      [
        [1, 'main', null, 'pending'],
        [2, 'main', 'draft', 'pending'],
      ],
    );
    assert.notEqual(requestHash(reqs[0]!), requestHash({ ...reqs[0]!, connection: 'other' }));
  });

  it('refuses the whole batch when one query is refused, and stores nothing', () => {
    assert.throws(
      () =>
        propose(store, config, {
          requests: [
            { sql: 'SELECT 1', title: 'ok' },
            { sql: 'DELETE FROM t', title: 'bad' },
          ],
        }),
      (e: Error) => e instanceof ProposeError && e.message.includes('#2'),
    );
    assert.equal(store.openBatches().length, 0);
  });

  it('refuses an unknown connection and an empty title', () => {
    assert.throws(
      () =>
        propose(store, config, {
          requests: [{ sql: 'SELECT 1', title: 'x', connection: 'other' }],
        }),
      /unknown connection/,
    );
    assert.throws(
      () => propose(store, config, { requests: [{ sql: 'SELECT 1', title: ' ' }] }),
      /title/,
    );
  });

  it('changes the hash when the SQL changes, only while pending, and binds the connection', () => {
    const { requestIds } = propose(store, config, {
      requests: [{ sql: 'SELECT 1', title: 'one' }],
    });
    const id = requestIds[0]!;
    const before = requestHash(store.mustGetRequest(id));
    assert.notEqual(requestHash(updateSql(store, id, 'SELECT 2')), before);
    assert.throws(() => updateSql(store, id, 'DROP TABLE t'), ProposeError);
    store.markRunning(id, store.mustGetRequest(id).sql);
    assert.throws(() => updateSql(store, id, 'SELECT 3'), /only a pending request/);
  });

  it('marks a query running only with the SQL that was checked', () => {
    const { requestIds } = propose(store, config, { requests: [{ sql: 'SELECT 1', title: 'a' }] });
    const id = requestIds[0]!;
    updateSql(store, id, 'SELECT 2');
    assert.equal(store.markRunning(id, 'SELECT 1'), false);
    assert.equal(store.markRunning(id, 'SELECT 2'), true);
    assert.throws(() => store.updateSql(id, 'SELECT 3'), /pending/);
  });

  it('records an answer without a run, only while waiting', () => {
    const { batchId, requestIds } = propose(store, config, {
      requests: [{ sql: 'SELECT 1', title: 'a', means: 'more than 0: real' }],
    });
    const id = requestIds[0]!;
    store.skip(id, 'assume-not');
    assert.deepEqual(
      [store.mustGetRequest(id).status, store.mustGetRequest(id).outcome],
      ['skipped', 'assume-not'],
    );
    assert.equal(store.getBatch(batchId)!.status, 'closed');
    assert.throws(() => store.skip(id, 'later'), /skipped/);
  });

  it('drops old rows after the retention period, but keeps summaries, plans and counts', () => {
    const { requestIds } = propose(store, config, {
      requests: [
        { sql: 'SELECT a, b FROM t WHERE id > 1', title: 'rows' },
        { sql: 'EXPLAIN FORMAT=TREE SELECT 1', title: 'tree plan' },
        { sql: 'EXPLAIN SELECT * FROM t WHERE id = 1', title: 'tabular plan' },
        { sql: 'SELECT COUNT(id) AS n FROM t', title: 'count' },
      ],
    });
    const [rows, tree, tabular, count] = requestIds as [number, number, number, number];
    const results: [number, string[], unknown[][]][] = [
      [
        rows,
        ['a', 'b'],
        [
          [1, 'x'],
          [2, 'y'],
        ],
      ],
      [tree, ['EXPLAIN'], [['-> Rows fetched']]],
      [tabular, ['id', 'select_type', 'table'], [[1, 'SIMPLE', 't']]],
      [count, ['n'], [[42]]],
    ];
    for (const [id, columns, data] of results) {
      store.markRunning(id, store.mustGetRequest(id).sql);
      store.recordRun(id, '2026-01-01T00:00:00.000Z', {
        ...done,
        columns,
        rows: data,
        rowCount: data.length,
      });
    }
    assert.equal(store.pruneRows(new Date('2000-01-01')), 0); // nothing that old
    assert.equal(store.pruneRows(new Date(Date.now() + 1000)), 2);
    const pruned = store.latestRun(rows)!;
    assert.deepEqual(
      [pruned.pruned, pruned.rows, pruned.rowCount, pruned.singleValue],
      [true, [], 2, null],
    );
    assert.deepEqual(store.latestRun(tree)!.rows, [['-> Rows fetched']]);
    assert.deepEqual(store.latestRun(tabular)!.rows, [[1, 'SIMPLE', 't']]);
    const counted = store.latestRun(count)!;
    assert.deepEqual([counted.pruned, counted.rows, counted.singleValue], [true, [], '42']);
    assert.equal(store.pruneRows(new Date(Date.now() + 1000)), 0); // once only
  });

  it('closes a batch once nothing is waiting or running', () => {
    const { batchId, requestIds } = propose(store, config, {
      requests: [
        { sql: 'SELECT 1', title: 'a' },
        { sql: 'SELECT 2', title: 'b' },
      ],
    });
    const [a, b] = requestIds as [number, number];
    store.markRunning(a, store.mustGetRequest(a).sql);
    store.recordRun(a, new Date().toISOString(), done);
    assert.equal(store.getBatch(batchId)!.status, 'open');
    store.skip(b);
    assert.equal(store.getBatch(batchId)!.status, 'closed');
    assert.equal(store.latestRun(a)!.rows[0]![0], 1);
  });

  it('adds to an open batch, after the existing queries', () => {
    const { batchId } = propose(store, config, { requests: [{ sql: 'SELECT 1', title: 'a' }] });
    propose(store, config, { batchId, requests: [{ sql: 'SELECT 2', title: 'b' }] });
    assert.deepEqual(
      store.batchRequests(batchId).map(r => r.seq),
      [1, 2],
    );
  });

  it('marks queries left running by a stopped page server as failed', () => {
    const { requestIds } = propose(store, config, { requests: [{ sql: 'SELECT 1', title: 'a' }] });
    store.markRunning(requestIds[0]!, store.mustGetRequest(requestIds[0]!).sql);
    assert.equal(store.failInterrupted(), 1);
    assert.equal(store.mustGetRequest(requestIds[0]!).status, 'failed');
  });
});

describe('an older store', () => {
  it('gains the newer columns and keeps its requests', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'qg-old-')), 'history.sqlite');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE batches (id INTEGER PRIMARY KEY, title TEXT NOT NULL, origin TEXT,
        status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
      CREATE TABLE requests (id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL, seq INTEGER NOT NULL,
        connection TEXT NOT NULL, title TEXT NOT NULL, purpose TEXT, means TEXT, source TEXT, origin TEXT,
        tags TEXT NOT NULL DEFAULT '[]', sql TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        comment TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE runs (id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL, started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL, status TEXT NOT NULL, error TEXT, columns TEXT NOT NULL, rows TEXT NOT NULL,
        row_count INTEGER NOT NULL, truncated INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
        rows_examined INTEGER, rows_sent INTEGER, note TEXT);
      INSERT INTO batches (id, title, created_at) VALUES (1, 'old', '2026-12-01');
      INSERT INTO requests (id, batch_id, seq, connection, title, sql, created_at, updated_at)
        VALUES (1, 1, 1, 'main', 'old query', 'SELECT 1', '2026-12-01', '2026-12-01');
    `);
    old.close();
    const store = new Store(path);
    assert.equal(store.mustGetRequest(1).outcome, null);
    store.skip(1, 'later');
    assert.equal(store.mustGetRequest(1).outcome, 'later');
    store.close();
    new Store(path).close(); // opening it again changes nothing
  });
});

describe('dropped rows on disk', () => {
  it('leaves nothing of them in the store file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-wipe-'));
    const path = join(dir, 'history.sqlite');
    const store = new Store(path);
    const marker = 'secret-row-value-7731';
    const { requestIds } = propose(store, config, {
      requests: [{ sql: 'SELECT a FROM t WHERE id = 1', title: 'rows' }],
    });
    const id = requestIds[0]!;
    store.markRunning(id, store.mustGetRequest(id).sql);
    store.recordRun(id, new Date().toISOString(), {
      ...done,
      columns: ['a'],
      rows: [[marker], [marker]],
      rowCount: 2,
    });
    store.db.pragma('wal_checkpoint(TRUNCATE)');
    const bytes = () =>
      ['', '-wal']
        .map(suffix => join(dir, `history.sqlite${suffix}`))
        .filter(f => existsSync(f))
        .map(f => readFileSync(f).toString('latin1'))
        .join('');
    assert.ok(bytes().includes(marker)); // control: it is there before
    assert.equal(store.pruneRows(new Date(Date.now() + 1000)), 1);
    assert.ok(!bytes().includes(marker));
    store.close();
  });
});

describe('history filters', () => {
  it('narrows by connection and by date, alone and with words', () => {
    const store = new Store(':memory:');
    const add = (connection: string, title: string) =>
      store.addRequests({ title }, [{ connection, title, sql: `SELECT 1 AS ${title}` }])
        .requestIds[0]!;
    const old = add('main', 'old');
    const replica = add('replica', 'newer');
    const main = add('main', 'newest');
    store.db
      .prepare('UPDATE requests SET created_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', old);
    const ids = (f: Parameters<Store['history']>[0]) => store.history(f, 10).map(r => r.id);
    assert.deepEqual(ids({ connection: 'main' }), [main, old]);
    assert.deepEqual(ids({ since: '2026-06-01T00:00:00.000Z' }), [main, replica]);
    assert.deepEqual(ids({ connection: 'main', since: '2026-06-01T00:00:00.000Z' }), [main]);
    assert.deepEqual(ids({ text: 'newer', connection: 'replica' }), [replica]);
    assert.deepEqual(ids({ text: 'newer', connection: 'main' }), []);
  });
});

describe('config', () => {
  it('refuses a password in the config', () => {
    assert.throws(
      () =>
        parseConfig({
          connections: { main: { host: 'h', user: 'u', database: 'd', password: 'x' } },
        }),
      /passwords never go in the config/,
    );
  });

  it('takes TLS as optional, but whole when given', () => {
    const c = parseConfig({ connections: { main: { host: 'h', user: 'u', database: 'd' } } });
    assert.equal(c.connections.main!.tls, undefined);
    assert.throws(
      () =>
        parseConfig({
          connections: { main: { host: 'h', user: 'u', database: 'd', tls: { ca: '/x' } } },
        }),
      /"tls" needs/,
    );
  });

  it('takes large tables and a retention period, and refuses bad ones', () => {
    const c = parseConfig({
      connections: { main: { host: 'h', user: 'u', database: 'd', largeTables: ['orders'] } },
      retention: { rowsDays: 7 },
    });
    assert.deepEqual([c.connections.main!.largeTables, c.retention.rowsDays], [['orders'], 7]);
    assert.throws(
      () =>
        parseConfig({
          connections: { main: { host: 'h', user: 'u', database: 'd', largeTables: 'orders' } },
        }),
      /largeTables/,
    );
    assert.throws(
      () =>
        parseConfig({
          connections: { main: { host: 'h', user: 'u', database: 'd' } },
          retention: { rowsDays: 0 },
        }),
      /rowsDays/,
    );
  });

  it('fills defaults', () => {
    const c = parseConfig({
      connections: { main: { host: 'h', user: 'u', database: 'd', tls: TLS } },
    });
    assert.deepEqual(
      [
        c.ui.port,
        c.connections.main!.port,
        c.connections.main!.maxExecutionMs,
        c.connections.main!.rowCap,
      ],
      [4480, 3306, 60_000, 5000],
    );
  });
});
