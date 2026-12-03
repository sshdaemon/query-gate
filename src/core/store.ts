import Database from 'better-sqlite3';
import { statementKind } from './guard.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** The person's answer to a data question without running it. */
export type Outcome = 'assume-real' | 'assume-not' | 'later';
export const OUTCOMES: readonly Outcome[] = ['assume-real', 'assume-not', 'later'];

export type RequestStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'withdrawn';
export type RunStatus = 'done' | 'failed' | 'cancelled';
export type SqlSource = 'captured' | 'draft';

export interface Batch {
  id: number;
  title: string;
  origin: Record<string, unknown> | null;
  status: 'open' | 'closed';
  createdAt: string;
  /** When its last query finished; null for batches closed before this was recorded. */
  closedAt: string | null;
}

export interface QueryRequest {
  id: number;
  batchId: number;
  seq: number;
  connection: string;
  title: string;
  purpose: string | null;
  means: string | null;
  source: SqlSource | null;
  origin: Record<string, unknown> | null;
  tags: string[];
  sql: string;
  status: RequestStatus;
  comment: string | null;
  outcome: Outcome | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunResult {
  status: RunStatus;
  error: string | null;
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  rowsExamined: number | null;
  rowsSent: number | null;
}

export interface Run extends RunResult {
  id: number;
  requestId: number;
  startedAt: string;
  finishedAt: string;
  note: string | null;
  /** The rows were dropped after the retention period; the summary stays. */
  pruned: boolean;
  /** A one-cell number kept when the rows were dropped. */
  singleValue: string | null;
}

export interface NewRequest {
  connection: string;
  title: string;
  sql: string;
  purpose?: string;
  means?: string;
  source?: SqlSource;
  origin?: Record<string, unknown>;
  tags?: string[];
}

/** A run that produced no result set. */
export function emptyResult(status: RunStatus, error: string, durationMs = 0): RunResult {
  return {
    status,
    error,
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    durationMs,
    rowsExamined: null,
    rowsSent: null,
  };
}

/**
 * What an approval is bound to: the connection and the exact SQL. Always computed from the
 * values about to be shown or run, never stored, so a write to the store can't forge it.
 */
export function requestHash(r: { connection: string; sql: string }): string {
  return createHash('sha256').update(`${r.connection}\0${r.sql}`, 'utf8').digest('hex');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  origin TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES batches(id),
  seq INTEGER NOT NULL,
  connection TEXT NOT NULL,
  title TEXT NOT NULL,
  purpose TEXT,
  means TEXT,
  source TEXT,
  origin TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  sql TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  comment TEXT,
  outcome TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS requests_batch ON requests(batch_id, seq);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests(id),
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  columns TEXT NOT NULL,
  rows TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  truncated INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  rows_examined INTEGER,
  rows_sent INTEGER,
  note TEXT,
  pruned INTEGER NOT NULL DEFAULT 0,
  single_value TEXT
);
CREATE INDEX IF NOT EXISTS runs_request ON runs(request_id, id);
`;

type Row = Record<string, unknown>;

export class Store {
  readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ':memory:') {
      // Results hold production rows: the folder is the owner's alone.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      chmodSync(dirname(path), 0o700);
    }
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    // Dropped rows are production data: zero freed pages instead of leaving them on disk.
    this.db.pragma('secure_delete = ON');
    this.db.exec(SCHEMA);
    // Stores made before these columns existed. Under the write lock, so two processes opening an
    // old store at once don't both add one.
    this.db
      .transaction(() => {
        this.addColumn('requests', 'outcome', 'TEXT');
        this.addColumn('runs', 'pruned', 'INTEGER NOT NULL DEFAULT 0');
        this.addColumn('runs', 'single_value', 'TEXT');
        this.addColumn('batches', 'closed_at', 'TEXT');
      })
      .immediate();
  }

  private addColumn(table: string, column: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some(c => c.name === column))
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  /**
   * Drops the rows of runs that finished before the cutoff, keeping their summary. A plan is kept
   * whole (it is the answer itself, and small), and a one-cell number such as a count is saved in
   * the summary first. Returns how many runs lost their rows.
   */
  pruneRows(before: Date): number {
    const candidates = this.db
      .prepare(
        `SELECT runs.*, requests.sql AS request_sql FROM runs JOIN requests ON requests.id = runs.request_id
         WHERE runs.finished_at < ? AND runs.pruned = 0 AND runs.rows != '[]'`,
      )
      .all(before.toISOString()) as Row[];
    const drop = this.db.prepare(
      "UPDATE runs SET rows = '[]', pruned = 1, single_value = ? WHERE id = ?",
    );
    const dropped = this.db.transaction(() => {
      let n = 0;
      for (const row of candidates) {
        const kind = statementKind(row.request_sql as string);
        if (kind === 'explain' || kind === 'explain-analyze') continue;
        const run = toRun(row);
        drop.run(numericCell(run) ?? null, run.id);
        n++;
      }
      return n;
    })();
    // The old pages are zeroed (secure_delete); move them out of the write-ahead log as well.
    if (dropped > 0) this.db.pragma('wal_checkpoint(TRUNCATE)');
    return dropped;
  }

  close(): void {
    this.db.close();
  }

  /** Changes whenever another connection (the MCP server, the CLI) commits. */
  dataVersion(): number {
    return this.db.pragma('data_version', { simple: true }) as number;
  }

  addRequests(
    target: { batchId: number } | { title: string; origin?: Record<string, unknown> },
    items: NewRequest[],
  ): { batchId: number; requestIds: number[] } {
    if (items.length === 0) throw new Error('Nothing to propose.');
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      let batchId: number;
      if ('batchId' in target) {
        const batch = this.getBatch(target.batchId);
        if (!batch) throw new Error(`Batch ${target.batchId} doesn't exist.`);
        if (batch.status !== 'open') throw new Error(`Batch ${target.batchId} is closed.`);
        batchId = batch.id;
      } else {
        batchId = Number(
          this.db
            .prepare('INSERT INTO batches (title, origin, created_at) VALUES (?, ?, ?)')
            .run(target.title, json(target.origin), now).lastInsertRowid,
        );
      }
      const maxSeq = (
        this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM requests WHERE batch_id = ?')
          .get(batchId) as { m: number }
      ).m;
      const insert = this.db.prepare(
        `INSERT INTO requests (batch_id, seq, connection, title, purpose, means, source, origin, tags, sql, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const requestIds = items.map((r, i) =>
        Number(
          insert.run(
            batchId,
            maxSeq + i + 1,
            r.connection,
            r.title,
            r.purpose ?? null,
            r.means ?? null,
            r.source ?? null,
            json(r.origin),
            JSON.stringify(r.tags ?? []),
            r.sql,
            now,
            now,
          ).lastInsertRowid,
        ),
      );
      return { batchId, requestIds };
    })();
  }

  updateSql(id: number, sql: string): QueryRequest {
    this.mustGetRequest(id);
    // Only while still pending: a page confirming it at the same moment wins.
    const res = this.db
      .prepare("UPDATE requests SET sql = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(sql, new Date().toISOString(), id);
    if (res.changes !== 1) {
      const status = this.mustGetRequest(id).status;
      throw new Error(`Request ${id} is ${status}; only a pending request can change.`);
    }
    return this.mustGetRequest(id);
  }

  /** Withdraws pending requests; returns the ids that changed. */
  withdraw(ids: number[]): number[] {
    return this.db.transaction(() => {
      const changed = ids.filter(id => this.getRequest(id)?.status === 'pending');
      for (const id of changed) this.setStatus(id, 'withdrawn');
      for (const batchId of new Set(changed.map(id => this.mustGetRequest(id).batchId)))
        this.closeBatchIfDone(batchId);
      return changed;
    })();
  }

  /**
   * Skips a waiting query. With an outcome, it answers a data question without running it.
   */
  skip(id: number, outcome: Outcome | null = null): void {
    const req = this.mustGetRequest(id);
    const res = this.db
      .prepare(
        "UPDATE requests SET status = 'skipped', outcome = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(outcome, new Date().toISOString(), id);
    if (res.changes !== 1) throw new Error(`Request ${id} is ${this.mustGetRequest(id).status}.`);
    this.closeBatchIfDone(req.batchId);
  }

  setComment(id: number, comment: string): void {
    this.mustGetRequest(id);
    this.db
      .prepare('UPDATE requests SET comment = ?, updated_at = ? WHERE id = ?')
      .run(comment || null, new Date().toISOString(), id);
  }

  setNote(runId: number, note: string): void {
    this.db.prepare('UPDATE runs SET note = ? WHERE id = ?').run(note || null, runId);
  }

  /**
   * Marks a pending request running, provided its SQL is still the SQL that was checked. Returns
   * false when it wasn't pending or its SQL changed in the meantime.
   */
  markRunning(id: number, sql: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE requests SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending' AND sql = ?",
      )
      .run(new Date().toISOString(), id, sql);
    return res.changes === 1;
  }

  recordRun(requestId: number, startedAt: string, result: RunResult): Run {
    return this.db.transaction(() => {
      const finishedAt = new Date().toISOString();
      const runId = Number(
        this.db
          .prepare(
            `INSERT INTO runs (request_id, started_at, finished_at, status, error, columns, rows, row_count, truncated, duration_ms, rows_examined, rows_sent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            requestId,
            startedAt,
            finishedAt,
            result.status,
            result.error,
            JSON.stringify(result.columns),
            JSON.stringify(result.rows),
            result.rowCount,
            result.truncated ? 1 : 0,
            Math.round(result.durationMs),
            result.rowsExamined,
            result.rowsSent,
          ).lastInsertRowid,
      );
      this.setStatus(requestId, result.status);
      this.closeBatchIfDone(this.mustGetRequest(requestId).batchId);
      return this.getRun(runId)!;
    })();
  }

  /** A request left running by a page server that stopped can never finish. */
  failInterrupted(): number {
    const stuck = this.db.prepare("SELECT id FROM requests WHERE status = 'running'").all() as {
      id: number;
    }[];
    for (const { id } of stuck) {
      const now = new Date().toISOString();
      this.recordRun(
        id,
        now,
        emptyResult('failed', 'The page server stopped while this query was running.'),
      );
    }
    return stuck.length;
  }

  getBatch(id: number): Batch | undefined {
    const row = this.db.prepare('SELECT * FROM batches WHERE id = ?').get(id) as Row | undefined;
    return row && toBatch(row);
  }

  getRequest(id: number): QueryRequest | undefined {
    const row = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as Row | undefined;
    return row && toRequest(row);
  }

  mustGetRequest(id: number): QueryRequest {
    const req = this.getRequest(id);
    if (!req) throw new Error(`Request ${id} doesn't exist.`);
    return req;
  }

  batchRequests(batchId: number): QueryRequest[] {
    return (
      this.db
        .prepare('SELECT * FROM requests WHERE batch_id = ? ORDER BY seq')
        .all(batchId) as Row[]
    ).map(toRequest);
  }

  openBatches(): Batch[] {
    return (
      this.db.prepare("SELECT * FROM batches WHERE status = 'open' ORDER BY id").all() as Row[]
    ).map(toBatch);
  }

  closedBatches(limit: number): Batch[] {
    return (
      this.db
        .prepare("SELECT * FROM batches WHERE status = 'closed' ORDER BY id DESC LIMIT ?")
        .all(limit) as Row[]
    ).map(toBatch);
  }

  /** Requests, newest first, narrowed by status, batch or a value in their origin. */
  listRequests(
    filter: { status?: RequestStatus; batchId?: number; origin?: string },
    limit: number,
  ): QueryRequest[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.status) {
      where.push('status = ?');
      args.push(filter.status);
    }
    if (filter.batchId !== undefined) {
      where.push('batch_id = ?');
      args.push(filter.batchId);
    }
    if (filter.origin) {
      where.push("origin LIKE ? ESCAPE '\\'");
      args.push(`%${likeEscape(filter.origin)}%`);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM requests ${clause} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit) as Row[];
    return rows.map(toRequest);
  }

  /**
   * Earlier requests, newest first: every word of `text` in their SQL, title, purpose, tags,
   * origin, comment or run notes, on a connection, since a date.
   */
  history(
    filter: { text?: string; connection?: string; since?: string },
    limit: number,
  ): QueryRequest[] {
    const where: string[] = [];
    const args: unknown[] = [];
    const haystack = `(r.sql || ' ' || r.title || ' ' || COALESCE(r.purpose, '') || ' ' || r.tags || ' ' ||
      COALESCE(r.origin, '') || ' ' || COALESCE(r.comment, '') || ' ' ||
      COALESCE((SELECT group_concat(note, ' ') FROM runs WHERE request_id = r.id), ''))`;
    for (const word of (filter.text ?? '').split(/\s+/).filter(Boolean)) {
      where.push(`${haystack} LIKE ? ESCAPE '\\'`);
      args.push(`%${likeEscape(word)}%`);
    }
    if (filter.connection) {
      where.push('r.connection = ?');
      args.push(filter.connection);
    }
    if (filter.since) {
      where.push('r.created_at >= ?');
      args.push(filter.since);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT r.* FROM requests r ${clause} ORDER BY r.id DESC LIMIT ?`)
      .all(...args, limit) as Row[];
    return rows.map(toRequest);
  }

  latestRun(requestId: number): Run | undefined {
    const row = this.db
      .prepare('SELECT * FROM runs WHERE request_id = ? ORDER BY id DESC LIMIT 1')
      .get(requestId) as Row | undefined;
    return row && toRun(row);
  }

  getRun(id: number): Run | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
    return row && toRun(row);
  }

  private setStatus(id: number, status: RequestStatus): void {
    this.db
      .prepare('UPDATE requests SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, new Date().toISOString(), id);
  }

  private closeBatchIfDone(batchId: number): void {
    const open = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM requests WHERE batch_id = ? AND status IN ('pending', 'running')",
      )
      .get(batchId) as { n: number };
    if (open.n === 0)
      this.db
        .prepare("UPDATE batches SET status = 'closed', closed_at = ? WHERE id = ?")
        .run(new Date().toISOString(), batchId);
  }
}

/** A result's one cell when it is a number (a count, a sum): the answer worth keeping. */
export function numericCell(run: Pick<Run, 'rowCount' | 'columns' | 'rows'>): string | undefined {
  if (run.rowCount !== 1 || run.columns.length !== 1) return undefined;
  const value = run.rows[0]?.[0];
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? value : undefined;
}

function likeEscape(s: string): string {
  return s.replaceAll(/[\\%_]/g, c => `\\${c}`);
}

function json(v: unknown): string | null {
  return v === undefined || v === null ? null : JSON.stringify(v);
}

function parse<T>(v: unknown, dflt: T): T {
  return typeof v === 'string' ? (JSON.parse(v) as T) : dflt;
}

function toBatch(r: Row): Batch {
  return {
    id: r.id as number,
    title: r.title as string,
    origin: parse(r.origin, null),
    status: r.status as Batch['status'],
    createdAt: r.created_at as string,
    closedAt: (r.closed_at as string | null) ?? null,
  };
}

function toRequest(r: Row): QueryRequest {
  return {
    id: r.id as number,
    batchId: r.batch_id as number,
    seq: r.seq as number,
    connection: r.connection as string,
    title: r.title as string,
    purpose: (r.purpose as string | null) ?? null,
    means: (r.means as string | null) ?? null,
    source: (r.source as SqlSource | null) ?? null,
    origin: parse(r.origin, null),
    tags: parse(r.tags, []),
    sql: r.sql as string,
    status: r.status as RequestStatus,
    comment: (r.comment as string | null) ?? null,
    outcome: (r.outcome as Outcome | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toRun(r: Row): Run {
  return {
    id: r.id as number,
    requestId: r.request_id as number,
    startedAt: r.started_at as string,
    finishedAt: r.finished_at as string,
    status: r.status as RunStatus,
    error: (r.error as string | null) ?? null,
    columns: parse(r.columns, []),
    rows: parse(r.rows, []),
    rowCount: r.row_count as number,
    truncated: r.truncated === 1,
    durationMs: r.duration_ms as number,
    rowsExamined: (r.rows_examined as number | null) ?? null,
    rowsSent: (r.rows_sent as number | null) ?? null,
    note: (r.note as string | null) ?? null,
    pruned: r.pruned === 1,
    singleValue: (r.single_value as string | null) ?? null,
  };
}
