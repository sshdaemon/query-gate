// The gate, end to end through the page server, with a fake database and a fake authenticator.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { parseConfig, type Config } from '../src/core/config.js';
import { propose, updateSql } from '../src/core/propose.js';
import { requestHash, Store, type RunResult } from '../src/core/store.js';
import { CredentialStore, type StoredCredential } from '../src/ui/credential.js';
import type { DbRunner, RunnerStatus } from '../src/ui/runner.js';
import { buildServer } from '../src/ui/server.js';
import type { Verifier } from '../src/ui/webauthn.js';

const PORT = 4499;
const ORIGIN = `http://localhost:${PORT}`;
const PASSWORD = 'correct horse';

const settle = () => new Promise(resolve => setImmediate(resolve));

class FakeRunner implements DbRunner {
  ran: string[] = [];
  private state: RunnerStatus = {
    state: 'disconnected',
    connection: null,
    busy: false,
    error: null,
    tunnel: null,
  };
  private release: (() => void) | undefined;
  hold = false;
  status() {
    return this.state;
  }
  private password: string | null = null;
  passwordMatches(password: string) {
    return this.password !== null && password === this.password;
  }
  async connect(name: string, password: string) {
    if (password !== PASSWORD) throw new Error('Access denied');
    this.password = password;
    this.state = { ...this.state, state: 'connected', connection: name };
  }
  async reconnect() {}
  async stop() {
    this.state = {
      state: 'disconnected',
      connection: null,
      busy: false,
      error: null,
      tunnel: null,
    };
  }
  async run(sql: string): Promise<RunResult> {
    this.ran.push(sql);
    this.state = { ...this.state, busy: true };
    if (this.hold) await new Promise<void>(resolve => (this.release = resolve));
    this.state = { ...this.state, busy: false };
    return {
      status: 'done',
      error: null,
      columns: ['x'],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
      rowsExamined: 1,
      rowsSent: 1,
    };
  }
  finish() {
    this.release?.();
  }
  async cancel() {
    return false;
  }
  onChange() {}
}

/** Answers "good" verify; anything else fails, like a wrong finger or a forged assertion. */
class FakeVerifier implements Verifier {
  private n = 0;
  async registrationOptions() {
    return { options: { challenge: 'reg' }, challenge: 'reg' };
  }
  async verifyRegistration(response: unknown): Promise<StoredCredential | null> {
    return response === 'good'
      ? { id: 'cred-1', publicKey: new Uint8Array([1, 2, 3]), counter: 0 }
      : null;
  }
  async authenticationOptions() {
    const challenge = `auth-${++this.n}`;
    return { options: { challenge }, challenge };
  }
  async verifyAuthentication(response: unknown) {
    return { verified: response === 'good', newCounter: 1 };
  }
}

describe('the gate', () => {
  let dir: string;
  let config: Config;
  let store: Store;
  let runner: FakeRunner;
  let app: FastifyInstance;
  let cookie = '';
  /** Stands in for the Keychain item; null makes reading it fail, as a refused prompt would. */
  let sealKey: Buffer | null = Buffer.alloc(32, 7);

  const call = async (
    method: 'GET' | 'POST',
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await app.inject({
      method,
      url,
      headers: {
        host: `localhost:${PORT}`,
        origin: ORIGIN,
        cookie,
        'content-type': 'application/json',
        ...headers,
      },
      payload: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const answer = res.headers['content-type']?.includes('json')
      ? (res.json() as Record<string, unknown>)
      : {};
    return { status: res.statusCode, body: answer, headers: res.headers };
  };

  const connect = async () => {
    const res = await call('POST', '/api/connect', { connection: 'main', password: PASSWORD });
    assert.equal(res.status, 200);
    cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return res;
  };

  const register = async () => {
    assert.equal(
      (await call('POST', '/api/webauthn/register-options', { password: PASSWORD })).status,
      200,
    );
    assert.equal((await call('POST', '/api/webauthn/register', { response: 'good' })).status, 200);
  };

  /** What the page shows for a batch: each waiting query with the hash of its SQL. */
  const shownOf = (batchId: number) =>
    store
      .batchRequests(batchId)
      .filter(r => r.status === 'pending')
      .map(r => ({ id: r.id, hash: requestHash(r) }));

  const approve = async (batchId: number, response = 'good', shown = shownOf(batchId)) => {
    const opts = await call('POST', `/api/batches/${batchId}/approve-options`, { shown });
    if (opts.status !== 200) return opts;
    return call('POST', `/api/batches/${batchId}/approve`, { response });
  };

  /** Confirm, sending the hash of the SQL the page showed (by default, what the store holds). */
  const run = (id: number, hash = requestHash(store.mustGetRequest(id)), headers = {}) =>
    call('POST', `/api/requests/${id}/run`, { hash }, headers);

  const queue = (...sqls: string[]) =>
    propose(store, config, {
      batchTitle: 'b',
      requests: sqls.map((sql, i) => ({ sql, title: `q${i + 1}` })),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qg-gate-'));
    config = parseConfig({
      connections: {
        main: {
          host: '127.0.0.1',
          user: 'u',
          database: 'd',
          tls: { ca: '/dev/null', servername: 'db' },
        },
      },
      ui: { port: PORT },
      dataDir: dir,
    });
    store = new Store(join(dir, 'history.sqlite'));
    runner = new FakeRunner();
    app = buildServer({
      config,
      store,
      runner,
      verifier: new FakeVerifier(),
      credentials: new CredentialStore(join(dir, 'credential.json')),
      sealKey: {
        key: async () => {
          if (!sealKey) throw new Error('User canceled the operation.');
          return sealKey;
        },
      },
      devBundle: true,
    });
    cookie = '';
    sealKey = Buffer.alloc(32, 7);
  });

  afterEach(async () => {
    await app.close();
    store.close();
  });

  it('only answers on http://localhost:<port>', async () => {
    assert.equal(
      (await call('GET', '/api/state', undefined, { host: `127.0.0.1:${PORT}` })).status,
      421,
    );
    assert.equal(
      (await call('GET', '/api/state', undefined, { host: `evil.example:${PORT}` })).status,
      421,
    );
  });

  it('refuses a POST from another origin, even with the session', async () => {
    await connect();
    const { batchId, requestIds } = queue('SELECT 1');
    await register();
    assert.equal((await approve(batchId)).status, 200);
    const res = await run(requestIds[0]!, undefined, { origin: 'http://evil.example' });
    assert.equal(res.status, 403);
    assert.deepEqual(runner.ran, []);
  });

  it('refuses to run without the browser session that typed the password', async () => {
    const { requestIds } = queue('SELECT 1');
    const res = await run(requestIds[0]!);
    assert.equal(res.status, 401);
    await connect();
    cookie = 'qg_session=forged';
    assert.equal((await run(requestIds[0]!)).status, 401);
    assert.deepEqual(runner.ran, []);
  });

  it('refuses a wrong password, and sets no session', async () => {
    const res = await call('POST', '/api/connect', { connection: 'main', password: 'nope' });
    assert.equal(res.status, 500);
    assert.equal(res.headers['set-cookie'], undefined);
  });

  it('needs a registered Touch ID key before a batch can be approved', async () => {
    await connect();
    const { batchId } = queue('SELECT 1');
    assert.equal(
      (await call('POST', `/api/batches/${batchId}/approve-options`, { shown: shownOf(batchId) }))
        .status,
      409,
    );
  });

  it('refuses to run before the batch is approved, and when Touch ID fails', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    assert.equal((await run(requestIds[0]!)).status, 403);
    assert.equal((await approve(batchId, 'bad')).status, 403);
    assert.equal((await run(requestIds[0]!)).status, 403);
    assert.deepEqual(runner.ran, []);
  });

  it('refuses an approval with no challenge issued', async () => {
    await connect();
    await register();
    const { batchId } = queue('SELECT 1');
    assert.equal(
      (await call('POST', `/api/batches/${batchId}/approve`, { response: 'good' })).status,
      400,
    );
  });

  it('runs an approved batch one confirm at a time, in order', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1', 'SELECT 2');
    const [a, b] = requestIds as [number, number];
    assert.equal((await approve(batchId)).status, 200);
    assert.equal((await run(b)).status, 409); // out of order
    assert.equal((await run(a)).status, 202);
    await settle();
    assert.equal((await run(a)).status, 409); // already ran
    assert.equal((await run(b)).status, 202);
    await settle();
    assert.deepEqual(runner.ran, ['SELECT 1', 'SELECT 2']);
    assert.equal(store.getBatch(batchId)!.status, 'closed');
    assert.ok(store.getBatch(batchId)!.closedAt);
    // A batch that just finished stays with the open ones, not folded into earlier batches.
    const state = (await call('GET', '/api/state')).body as {
      batches: { id: number }[];
      history: { id: number }[];
    };
    assert.ok(state.batches.some(x => x.id === batchId));
    assert.ok(!state.history.some(x => x.id === batchId));
  });

  it('folds a batch into earlier batches 30 minutes after it closed, or at once without a close time', async () => {
    const old = queue('SELECT 1').batchId;
    const unknown = queue('SELECT 2').batchId;
    const raw = new Database(join(dir, 'history.sqlite'));
    raw
      .prepare("UPDATE batches SET status = 'closed', closed_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 31 * 60_000).toISOString(), old);
    raw.prepare("UPDATE batches SET status = 'closed', closed_at = NULL WHERE id = ?").run(unknown);
    raw.close();
    const state = (await call('GET', '/api/state')).body as {
      batches: { id: number }[];
      history: { id: number }[];
    };
    for (const id of [old, unknown]) {
      assert.ok(!state.batches.some(x => x.id === id), `batch ${id} still listed`);
      assert.ok(
        state.history.some(x => x.id === id),
        `batch ${id} not in history`,
      );
    }
  });

  it('refuses a query whose SQL changed after approval', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    await approve(batchId);
    updateSql(store, requestIds[0]!, 'SELECT 2');
    const res = await run(requestIds[0]!);
    assert.equal(res.status, 403);
    assert.match(String(res.body.error), /changed after/);
    assert.equal((await approve(batchId)).status, 200);
    assert.equal((await run(requestIds[0]!)).status, 202);
    await settle();
    assert.deepEqual(runner.ran, ['SELECT 2']);
  });

  it('refuses a query added to the batch after approval', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    await approve(batchId);
    const added = propose(store, config, {
      batchId,
      requests: [{ sql: 'SELECT 99', title: 'late' }],
    }).requestIds[0]!;
    await run(requestIds[0]!);
    await settle();
    const res = await run(added);
    assert.equal(res.status, 403);
    assert.match(String(res.body.error), /added after/);
    assert.deepEqual(runner.ran, ['SELECT 1']);
  });

  it('refuses a batch that changed between the challenge and the approval', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    assert.equal(
      (await call('POST', `/api/batches/${batchId}/approve-options`, { shown: shownOf(batchId) }))
        .status,
      200,
    );
    updateSql(store, requestIds[0]!, 'SELECT 2');
    assert.equal(
      (await call('POST', `/api/batches/${batchId}/approve`, { response: 'good' })).status,
      409,
    );
  });

  it('refuses SQL swapped in the store after approval, whatever the page sends', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    const id = requestIds[0]!;
    const shownHash = requestHash(store.mustGetRequest(id));
    await approve(batchId);
    // A direct write to the store, as anything with access to the file could make.
    store.db
      .prepare('UPDATE requests SET sql = ? WHERE id = ?')
      .run('SELECT secret FROM users', id);
    // The page still showing the old SQL: what would run isn't what it showed.
    assert.equal((await run(id, shownHash)).status, 409);
    // The page showing the new SQL: the approval doesn't cover it.
    assert.equal((await run(id)).status, 403);
    assert.deepEqual(runner.ran, []);
  });

  it('refuses an approved query moved to another connection in the store', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    await approve(batchId);
    store.db.prepare("UPDATE requests SET connection = 'other' WHERE id = ?").run(requestIds[0]);
    assert.equal((await run(requestIds[0]!)).status, 403);
    assert.deepEqual(runner.ran, []);
  });

  it('checks the SQL again at run time, even if the store was edited behind its back', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    await approve(batchId);
    store.db
      .prepare('UPDATE requests SET sql = ? WHERE id = ?')
      .run('DELETE FROM t', requestIds[0]);
    assert.equal((await run(requestIds[0]!)).status, 403);
    assert.deepEqual(runner.ran, []);
  });

  it('approves only what the page showed', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    const shown = shownOf(batchId);
    updateSql(store, requestIds[0]!, 'SELECT 2'); // lands just before the click
    assert.equal((await approve(batchId, 'good', shown)).status, 409);
    assert.equal((await approve(batchId, 'good', [])).status, 409);
    assert.equal((await approve(batchId)).status, 200);
  });

  it('needs the database password to register a Touch ID key', async () => {
    await connect();
    assert.equal((await call('POST', '/api/webauthn/register-options')).status, 403);
    const wrong = await call('POST', '/api/webauthn/register-options', { password: 'nope' });
    assert.equal(wrong.status, 403);
    assert.equal((await call('POST', '/api/webauthn/register', { response: 'good' })).status, 400);
  });

  it('keeps the session and connection when someone connects with a wrong password', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    await approve(batchId);
    const mine = cookie;
    cookie = '';
    const res = await call('POST', '/api/connect', { connection: 'main', password: 'nope' });
    assert.equal(res.status, 500);
    cookie = mine;
    assert.equal((await call('GET', '/api/state')).body.session, true);
    assert.equal((await run(requestIds[0]!)).status, 202);
  });

  it('ignores a Touch ID key file not sealed with the password', async () => {
    await connect();
    await register();
    const path = join(dir, 'credential.json');
    const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      path,
      JSON.stringify({ ...file, publicKey: Buffer.from([9, 9, 9]).toString('base64url') }),
    );
    await connect();
    const state = await call('GET', '/api/state');
    assert.equal(state.body.credential, 'tampered');
    const { batchId } = queue('SELECT 1');
    assert.equal(
      (await call('POST', `/api/batches/${batchId}/approve-options`, { shown: shownOf(batchId) }))
        .status,
      409,
    );
  });

  it('keeps a sealed key across connects', async () => {
    await connect();
    await register();
    await call('POST', '/api/stop');
    await connect();
    assert.equal((await call('GET', '/api/state')).body.credential, 'valid');
  });

  it('drops the session and every approval on Stop', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    await approve(batchId);
    const old = cookie;
    assert.equal((await call('POST', '/api/stop')).status, 200);
    cookie = old;
    assert.equal((await run(requestIds[0]!)).status, 401);
    await connect();
    assert.equal((await run(requestIds[0]!)).status, 403); // approval gone
    assert.deepEqual(runner.ran, []);
  });

  it('runs one query at a time', async () => {
    await connect();
    await register();
    const a = queue('SELECT 1');
    const b = queue('SELECT 2');
    await approve(a.batchId);
    await approve(b.batchId);
    runner.hold = true;
    assert.equal((await run(a.requestIds[0]!)).status, 202);
    await settle();
    const res = await run(b.requestIds[0]!);
    assert.equal(res.status, 409);
    assert.match(String(res.body.error), /Another query is running/);
    runner.finish();
    await settle();
    assert.equal((await run(b.requestIds[0]!)).status, 202);
    await settle();
    assert.deepEqual(runner.ran, ['SELECT 1', 'SELECT 2']);
  });

  it('records an answer without a run from the page, with the session only', async () => {
    const { requestIds } = queue('SELECT 1');
    const id = requestIds[0]!;
    assert.equal(
      (await call('POST', `/api/requests/${id}/skip`, { outcome: 'later' })).status,
      401,
    );
    await connect();
    assert.equal(
      (await call('POST', `/api/requests/${id}/skip`, { outcome: 'maybe' })).status,
      400,
    );
    assert.equal(
      (await call('POST', `/api/requests/${id}/skip`, { outcome: 'assume-real' })).status,
      200,
    );
    assert.equal(store.mustGetRequest(id).outcome, 'assume-real');
    assert.deepEqual(runner.ran, []);
  });

  it('shows lint warnings on the page', async () => {
    queue('SELECT * FROM t WHERE id = 1');
    const state = await call('GET', '/api/state');
    const batches = state.body.batches as { requests: { lint: string[] }[] }[];
    assert.match(batches[0]!.requests[0]!.lint.join(), /SELECT \*/);
  });

  it('searches the history without a session, and runs a query again only with one', async () => {
    const { requestIds } = queue('SELECT COUNT(id) AS n FROM orders');
    const id = requestIds[0]!;
    const found = await call('GET', `/api/history?q=${encodeURIComponent('orders')}`);
    assert.equal(found.status, 200);
    assert.deepEqual(
      (found.body as unknown as { id: number }[]).map(r => r.id),
      [id],
    );
    const none = await call(
      'GET',
      `/api/history?connection=other&since=${encodeURIComponent('2000-01-01T00:00:00.000Z')}`,
    );
    assert.deepEqual(none.body, []);
    const some = await call(
      'GET',
      `/api/history?connection=main&since=${encodeURIComponent('2000-01-01T00:00:00.000Z')}`,
    );
    assert.deepEqual(
      (some.body as unknown as { id: number }[]).map(r => r.id),
      [id],
    );
    assert.equal((await call('POST', `/api/requests/${id}/again`)).status, 401);
    await connect();
    const again = await call('POST', `/api/requests/${id}/again`);
    assert.equal(again.status, 200);
    const copy = store.mustGetRequest((again.body.requestIds as number[])[0]!);
    assert.deepEqual(
      [copy.sql, copy.status, copy.origin],
      [store.mustGetRequest(id).sql, 'pending', { tool: 'page', again: id }],
    );
    assert.notEqual(copy.batchId, store.mustGetRequest(id).batchId);
    assert.deepEqual(runner.ran, []); // queued, not run: it needs approving like any other
  });

  it('ignores a Touch ID key file sealed with another Keychain key', async () => {
    await connect();
    await register();
    sealKey = Buffer.alloc(32, 8);
    await connect();
    assert.equal((await call('GET', '/api/state')).body.credential, 'tampered');
  });

  it('allows no approvals when the Keychain key cannot be read', async () => {
    sealKey = null;
    await connect();
    assert.equal((await call('GET', '/api/state')).body.credential, 'unavailable');
    const res = await call('POST', '/api/webauthn/register-options', { password: PASSWORD });
    assert.equal(res.status, 409);
    const { batchId } = queue('SELECT 1');
    assert.equal((await approve(batchId)).status, 409);
  });

  it('asks for approval again when a query is added after the batch was approved', async () => {
    await connect();
    await register();
    const { batchId } = queue('SELECT 1');
    const view = async () =>
      (
        (await call('GET', '/api/state')).body.batches as { id: number; needsApproval: boolean }[]
      ).find(b => b.id === batchId)!;
    assert.equal((await view()).needsApproval, true);
    await approve(batchId);
    assert.equal((await view()).needsApproval, false);
    propose(store, config, { batchId, requests: [{ sql: 'SELECT 2', title: 'late' }] });
    assert.equal((await view()).needsApproval, true);
    assert.equal((await approve(batchId)).status, 200);
    assert.equal((await view()).needsApproval, false);
  });

  it('stays up when a result cannot be recorded', async () => {
    await connect();
    await register();
    const { batchId, requestIds } = queue('SELECT 1');
    await approve(batchId);
    runner.hold = true;
    assert.equal((await run(requestIds[0]!)).status, 202);
    await settle();
    // The row disappears while the query runs, so recording its result fails twice.
    store.db.pragma('foreign_keys = OFF');
    store.db.prepare('DELETE FROM requests WHERE id = ?').run(requestIds[0]);
    store.db.pragma('foreign_keys = ON');
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(' '));
    try {
      runner.finish();
      await new Promise(resolve => setTimeout(resolve, 50));
    } finally {
      console.error = log;
    }
    assert.match(String(errors[0]), /couldn't record the result/);
    assert.equal((await call('GET', '/api/state')).status, 200);
  });
});
