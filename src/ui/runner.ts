import mysql from 'mysql2';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import type { Config, ConnectionConfig } from '../core/config.js';
import { emptyResult, type RunResult } from '../core/store.js';
import { isPortOpen, Tunnel, waitForPort } from './tunnel.js';

export type RunnerState = 'disconnected' | 'connecting' | 'connected' | 'lost';

export interface RunnerStatus {
  state: RunnerState;
  connection: string | null;
  busy: boolean;
  error: string | null;
  tunnel: { running: boolean; signInUrl: string | null; recent: string[] } | null;
}

/** What the page server needs from a database runner; tests swap in a fake. */
export interface DbRunner {
  status(): RunnerStatus;
  connect(name: string, password: string): Promise<void>;
  reconnect(): Promise<void>;
  /** Whether this is the password of the current connection. */
  passwordMatches(password: string): boolean;
  stop(): Promise<void>;
  run(sql: string): Promise<RunResult>;
  cancel(): Promise<boolean>;
  onChange(cb: () => void): void;
}

const CONNECT_TIMEOUT_MS = 90_000; // a tunnel may wait for a browser sign-in on the first connection
const TUNNEL_START_MS = 60_000;
const ER_QUERY_INTERRUPTED = 1317;
const ER_QUERY_TIMEOUT = 3024;

/**
 * The only place that ever holds a database password or connection. The password lives in
 * this object's memory from connect() until stop(), and nowhere else.
 */
export class MysqlRunner implements DbRunner {
  private state: RunnerState = 'disconnected';
  private name: string | null = null;
  private password: string | null = null;
  private conn: mysql.Connection | null = null;
  private tunnel: Tunnel | null = null;
  private connecting: { name: string; tunnel: Tunnel | null } | null = null;
  private busy = false;
  private cancelRequested = false;
  /** Ends the running query's wait when its connection is closed under it. */
  private abortRun: ((err: Error) => void) | null = null;
  private error: string | null = null;
  private listeners: (() => void)[] = [];

  constructor(private readonly config: Config) {}

  onChange(cb: () => void): void {
    this.listeners.push(cb);
  }

  status(): RunnerStatus {
    const tunnel = this.connecting ? (this.connecting.tunnel ?? this.tunnel) : this.tunnel;
    return {
      state: this.connecting ? 'connecting' : this.state,
      connection: this.connecting ? this.connecting.name : this.name,
      busy: this.busy,
      error: this.error,
      tunnel: tunnel
        ? { running: tunnel.running, signInUrl: tunnel.signInUrl, recent: tunnel.recentLines() }
        : null,
    };
  }

  /**
   * Opens a new connection and only then replaces the current one, so a failed attempt (a wrong
   * password, say) leaves the connection, its password and its tunnel as they were.
   */
  async connect(name: string, password: string): Promise<void> {
    const cfg = this.config.connections[name];
    if (!cfg) throw new Error(`Unknown connection "${name}".`);
    if (this.connecting) throw new Error('Already connecting.');
    this.connecting = { name, tunnel: null };
    this.emit();
    let fresh: Tunnel | null = null;
    try {
      const own = this.name === name && this.tunnel?.running ? this.tunnel : null;
      fresh = await this.preparePort(cfg, own);
      const conn = await this.open(cfg, password);
      const keep = fresh ?? own;
      this.dropConnection();
      if (this.tunnel && this.tunnel !== keep) this.tunnel.stop();
      this.tunnel = keep;
      this.conn = conn;
      this.name = name;
      this.password = password;
      this.error = null;
      this.state = 'connected';
    } catch (err) {
      fresh?.stop();
      this.error = (err as Error).message;
      throw err;
    } finally {
      this.connecting = null;
      this.emit();
    }
  }

  passwordMatches(password: string): boolean {
    if (this.password === null) return false;
    const a = createHash('sha256').update(password).digest();
    const b = createHash('sha256').update(this.password).digest();
    return timingSafeEqual(a, b);
  }

  async reconnect(): Promise<void> {
    if (!this.name || this.password === null)
      throw new Error('Not connected: connect with the password first.');
    await this.connect(this.name, this.password);
  }

  async stop(): Promise<void> {
    // A query still running is killed while the password and tunnel are still there.
    if (this.busy && this.conn) {
      this.cancelRequested = true;
      await withTimeout(this.kill(this.conn.threadId), 2000);
    }
    this.dropConnection();
    this.tunnel?.stop();
    this.tunnel = null;
    this.password = null;
    this.name = null;
    this.error = null;
    this.setState('disconnected');
  }

  async run(sql: string): Promise<RunResult> {
    const cfg = this.name ? this.config.connections[this.name] : undefined;
    const conn = this.conn;
    if (this.state !== 'connected' || !conn || !cfg) throw new Error('Not connected.');
    if (this.busy) throw new Error('Another query is running.');
    this.busy = true;
    this.cancelRequested = false;
    this.emit();
    const threadId = conn.threadId;
    // Backstop for statements max_execution_time doesn't cover (SHOW, DESCRIBE).
    const backstop = setTimeout(() => void this.kill(threadId), cfg.maxExecutionMs + 5000);
    const started = performance.now();
    const aborted = new Promise<never>((_resolve, reject) => (this.abortRun = reject));
    aborted.catch(() => {}); // only ever raced below
    try {
      const res = await Promise.race([streamQuery(conn, sql, cfg.rowCap), aborted]);
      const counters = await Promise.race([this.counters(conn), aborted]);
      return {
        status: 'done',
        error: null,
        columns: res.columns,
        rows: res.rows,
        rowCount: res.rowCount,
        truncated: res.rowCount > res.rows.length,
        durationMs: performance.now() - started,
        ...counters,
      };
    } catch (err) {
      const e = err as { errno?: number; message: string; fatal?: boolean };
      const durationMs = performance.now() - started;
      if (err instanceof StoppedError) return emptyResult('cancelled', err.message, durationMs);
      if (this.cancelRequested && e.errno === ER_QUERY_INTERRUPTED)
        return emptyResult('cancelled', 'Cancelled.', durationMs);
      if (e.errno === ER_QUERY_TIMEOUT || e.errno === ER_QUERY_INTERRUPTED) {
        const cap = Math.round(cfg.maxExecutionMs / 1000);
        return emptyResult('failed', `Stopped at the ${cap}s time cap.`, durationMs);
      }
      if (e.fatal) this.markLost(e.message);
      return emptyResult('failed', e.message, durationMs);
    } finally {
      clearTimeout(backstop);
      this.abortRun = null;
      this.busy = false;
      this.emit();
    }
  }

  async cancel(): Promise<boolean> {
    if (!this.busy || !this.conn) return false;
    this.cancelRequested = true;
    await this.kill(this.conn.threadId);
    return true;
  }

  private async kill(threadId: number | null): Promise<void> {
    const cfg = this.name ? this.config.connections[this.name] : undefined;
    if (threadId === null || !cfg || this.password === null) return;
    const killer = mysql.createConnection(connectionOptions(cfg, this.password));
    try {
      await new Promise<void>((resolve, reject) =>
        killer.query(`KILL QUERY ${Number(threadId)}`, err => (err ? reject(err) : resolve())),
      );
    } catch (err) {
      this.error = `Cancel failed: ${(err as Error).message}`;
      this.emit();
    } finally {
      killer.destroy();
    }
  }

  private async counters(
    conn: mysql.Connection,
  ): Promise<{ rowsExamined: number | null; rowsSent: number | null }> {
    try {
      const rows = await queryRows(
        conn,
        'SELECT ROWS_EXAMINED AS e, ROWS_SENT AS s FROM performance_schema.events_statements_history ' +
          'WHERE THREAD_ID = PS_CURRENT_THREAD_ID() ORDER BY EVENT_ID DESC LIMIT 1',
      );
      const row = rows[0] as { e?: unknown; s?: unknown } | undefined;
      return row
        ? { rowsExamined: toNumber(row.e), rowsSent: toNumber(row.s) }
        : { rowsExamined: null, rowsSent: null };
    } catch {
      return { rowsExamined: null, rowsSent: null }; // performance_schema off or not granted
    }
  }

  /**
   * Makes sure the port answers. Returns a tunnel started for this attempt, or null when the
   * connection's own running tunnel, or a port that was already open, is used.
   */
  private async preparePort(cfg: ConnectionConfig, own: Tunnel | null): Promise<Tunnel | null> {
    if (own) {
      await this.waitForTunnel(cfg, own);
      return null;
    }
    // A tunnel someone else started: use it, and never stop it.
    if (await isPortOpen(cfg.host, cfg.port)) return null;
    if (!cfg.tunnel)
      throw new Error(
        `Nothing answers on ${cfg.host}:${cfg.port}, and this connection has no tunnel command.`,
      );
    const tunnel = new Tunnel(cfg.tunnel.command, join(this.config.dataDir, 'tunnel.log'), () =>
      this.emit(),
    );
    if (this.connecting) this.connecting.tunnel = tunnel;
    tunnel.start();
    try {
      await this.waitForTunnel(cfg, tunnel);
    } catch (err) {
      tunnel.stop();
      throw err;
    }
    return tunnel;
  }

  private waitForTunnel(cfg: ConnectionConfig, tunnel: Tunnel): Promise<void> {
    return waitForPort(cfg.host, cfg.port, TUNNEL_START_MS, () =>
      tunnel.running
        ? null
        : `The tunnel exited (${tunnel.exitCode}). Last output:\n${tunnel.recentLines(8).join('\n')}`,
    );
  }

  private open(cfg: ConnectionConfig, password: string): Promise<mysql.Connection> {
    return new Promise((resolve, reject) => {
      const conn = mysql.createConnection({
        ...connectionOptions(cfg, password),
        connectTimeout: CONNECT_TIMEOUT_MS,
      });
      conn.connect(async err => {
        if (err) {
          conn.destroy();
          reject(new Error(err.message));
          return;
        }
        try {
          await queryRows(conn, 'SET SESSION TRANSACTION READ ONLY');
          await useDefaultQuoting(conn);
          await queryRows(conn, `SET SESSION max_execution_time = ${Number(cfg.maxExecutionMs)}`);
          await queryRows(conn, 'SELECT 1');
        } catch (e) {
          conn.destroy();
          reject(
            new Error(
              `Connected, but setting up the read-only session failed: ${(e as Error).message}`,
            ),
          );
          return;
        }
        conn.on('error', (e: { fatal?: boolean; message: string }) => {
          if (e.fatal && this.conn === conn) this.markLost(e.message);
        });
        conn.on('end', () => {
          if (this.conn === conn) this.markLost('The connection closed.');
        });
        resolve(conn);
      });
    });
  }

  private markLost(message: string): void {
    this.conn = null;
    this.abortRun?.(new StoppedError());
    this.error = `Connection lost: ${message}`;
    this.setState('lost');
  }

  private dropConnection(): void {
    const conn = this.conn;
    this.conn = null;
    // mysql2 never settles a query whose connection it closed itself, so end the wait here.
    this.abortRun?.(new StoppedError());
    conn?.destroy();
  }

  private setState(state: RunnerState): void {
    this.state = state;
    this.emit();
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }
}

function connectionOptions(cfg: ConnectionConfig, password: string): mysql.ConnectionOptions {
  const tls = cfg.tls;
  const target: mysql.ConnectionOptions = tls
    ? {
        // mysql2 checks the certificate's host name only when "host" is a name, so it gets the
        // name on the certificate while the socket itself goes to the configured address.
        host: tls.servername,
        stream: () => netConnect({ host: cfg.host, port: cfg.port }),
        ssl: { ca: readFileSync(tls.ca, 'utf8'), rejectUnauthorized: true, verifyIdentity: true },
      }
    : { host: cfg.host };
  return {
    ...target,
    port: cfg.port,
    user: cfg.user,
    password,
    database: cfg.database,
    multipleStatements: false,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    charset: 'utf8mb4',
  };
}

// The guard reads "..." as a string and \ as an escape, as MySQL does by default. These modes
// change that, so the session never runs with them.
const QUOTING_MODES = new Set(['ANSI', 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES']);

async function useDefaultQuoting(conn: mysql.Connection): Promise<void> {
  const modes = async () => {
    const [row] = (await queryRows(conn, 'SELECT @@SESSION.sql_mode AS m')) as { m: string }[];
    return String(row?.m ?? '')
      .split(',')
      .filter(Boolean);
  };
  const current = await modes();
  if (!current.some(m => QUOTING_MODES.has(m))) return;
  const kept = current.filter(m => !QUOTING_MODES.has(m)).join(',');
  await queryRows(conn, `SET SESSION sql_mode = ${conn.escape(kept)}`);
  const after = await modes();
  if (after.some(m => QUOTING_MODES.has(m)))
    throw new Error(`The server keeps sql_mode ${after.join(',')}, which changes how quotes read.`);
}

class StoppedError extends Error {
  constructor() {
    super('Stopped while running: the connection was closed.');
  }
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return Promise.race([p, new Promise<void>(resolve => setTimeout(resolve, ms))]);
}

function queryRows(conn: mysql.Connection, sql: string): Promise<unknown[]> {
  return new Promise((resolve, reject) =>
    conn.query(sql, (err, rows) =>
      err ? reject(err) : resolve(Array.isArray(rows) ? (rows as unknown[]) : []),
    ),
  );
}

function streamQuery(
  conn: mysql.Connection,
  sql: string,
  cap: number,
): Promise<{ columns: string[]; rows: unknown[][]; rowCount: number }> {
  return new Promise((resolve, reject) => {
    let columns: string[] = [];
    const rows: unknown[][] = [];
    let rowCount = 0;
    const q = conn.query({ sql, rowsAsArray: true });
    q.on('fields', (fields: { name: string }[] | undefined) => {
      if (fields) columns = fields.map(f => f.name);
    });
    q.on('result', (row: unknown) => {
      if (!Array.isArray(row)) return; // an OK packet, not a row
      rowCount++;
      if (rows.length < cap) rows.push(row.map(cell));
    });
    q.on('error', reject);
    q.on('end', () => resolve({ columns, rows, rowCount }));
  });
}

function cell(v: unknown): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    return v;
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v))
    return `0x${v.subarray(0, 64).toString('hex')}${v.length > 64 ? '…' : ''}`;
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v);
}

function toNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
