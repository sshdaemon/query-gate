// What the page server answers, as far as the page uses it.

export type RequestStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'withdrawn';
export type Kind = 'select' | 'explain' | 'explain-analyze' | 'show' | 'describe';

export type RunSummary = {
  id: number;
  requestId: number;
  startedAt: string;
  finishedAt: string;
  status: 'done' | 'failed' | 'cancelled';
  error: string | null;
  columns: string[];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  rowsExamined: number | null;
  rowsSent: number | null;
  note: string | null;
  pruned: boolean;
  singleValue: string | null;
};

export type Run = RunSummary & { rows: unknown[][] };

export type QueryRequest = {
  id: number;
  batchId: number;
  seq: number;
  connection: string;
  title: string;
  purpose: string | null;
  means: string | null;
  source: 'captured' | 'draft' | null;
  origin: Record<string, unknown> | null;
  tags: string[];
  sql: string;
  /** Hash of the connection and SQL as shown; approvals and confirms send it back. */
  hash: string;
  /** Warnings about the SQL; it can still run. */
  lint: string[];
  kind: Kind;
  status: RequestStatus;
  comment: string | null;
  outcome: 'assume-real' | 'assume-not' | 'later' | null;
  createdAt: string;
  approved: boolean;
  next: boolean;
  lastRun: RunSummary | null;
};

/** A query found in the history. */
export type Found = Omit<QueryRequest, 'approved' | 'next' | 'hash' | 'lint' | 'kind'>;

export type Batch = {
  id: number;
  title: string;
  origin: Record<string, unknown> | null;
  status: 'open' | 'closed';
  createdAt: string;
  approved: boolean;
  /** Something waiting isn't covered by an approval: new, changed, or never approved. */
  needsApproval: boolean;
  requests: QueryRequest[];
};

export type Connection = {
  name: string;
  host: string;
  port: number;
  user: string;
  database: string;
  hasTunnel: boolean;
  maxExecutionMs: number;
  rowCap: number;
};

export type RunnerStatus = {
  state: 'disconnected' | 'connecting' | 'connected' | 'lost';
  connection: string | null;
  busy: boolean;
  error: string | null;
  tunnel: { running: boolean; signInUrl: string | null; recent: string[] } | null;
};

export type State = {
  origin: string;
  connections: Connection[];
  runner: RunnerStatus;
  session: boolean;
  credential: 'none' | 'valid' | 'tampered' | 'unavailable' | null;
  credentialProblem: string | null;
  batches: Batch[];
  history: Batch[];
};

async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  return body as T;
}

export const get = async <T>(path: string): Promise<T> =>
  answer<T>(await fetch(path, { cache: 'no-store' }));

export const post = async <T = { ok: boolean }>(path: string, body: unknown = {}): Promise<T> =>
  answer<T>(
    await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    }),
  );
