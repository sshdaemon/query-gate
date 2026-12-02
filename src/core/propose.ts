import type { Config } from './config.js';
import { checkStatement } from './guard.js';
import type { NewRequest, QueryRequest, SqlSource, Store } from './store.js';

export interface ProposeItem {
  sql: string;
  title: string;
  connection?: string;
  purpose?: string;
  means?: string;
  source?: SqlSource;
  tags?: string[];
}

export interface ProposeInput {
  /** Adds to an open batch; otherwise a new batch is made with batchTitle. */
  batchId?: number;
  batchTitle?: string;
  origin?: Record<string, unknown>;
  requests: ProposeItem[];
}

export class ProposeError extends Error {}

/** Checks every query before anything is stored, so a refused query never reaches the page. */
export function propose(
  store: Store,
  config: Config,
  input: ProposeInput,
): { batchId: number; requestIds: number[] } {
  if (input.requests.length === 0) throw new ProposeError('Nothing to propose.');
  const names = Object.keys(config.connections);
  const problems: string[] = [];
  const items: NewRequest[] = input.requests.map((r, i) => {
    const label = `#${i + 1} (${r.title || 'untitled'})`;
    const connection = r.connection ?? (names.length === 1 ? names[0]! : '');
    if (!connection) problems.push(`${label}: name a connection (${names.join(', ')}).`);
    else if (!config.connections[connection])
      problems.push(`${label}: unknown connection "${connection}".`);
    if (!r.title?.trim()) problems.push(`${label}: needs a title.`);
    if (r.source !== undefined && r.source !== 'captured' && r.source !== 'draft')
      problems.push(`${label}: source must be "captured" or "draft".`);
    const check = checkStatement(r.sql ?? '');
    if (!check.ok) problems.push(`${label}: ${check.reason}`);
    return {
      connection,
      title: r.title?.trim() ?? '',
      sql: r.sql.trim(),
      purpose: r.purpose,
      means: r.means,
      source: r.source,
      origin: input.origin,
      tags: r.tags,
    };
  });
  if (problems.length > 0) throw new ProposeError(problems.join('\n'));
  if (input.batchId !== undefined) return store.addRequests({ batchId: input.batchId }, items);
  const title = input.batchTitle?.trim() || items[0]!.title;
  return store.addRequests({ title, origin: input.origin }, items);
}

export function updateSql(store: Store, id: number, sql: string): QueryRequest {
  const check = checkStatement(sql);
  if (!check.ok) throw new ProposeError(check.reason);
  return store.updateSql(id, sql.trim());
}
