// How requests and results are shown to the agent: compact, capped, and the same in every tool.
import { statementKind } from '../core/guard.js';
import type { QueryRequest, Run, Store } from '../core/store.js';

const CELL_CAP = 300;
const PLAN_CAP = 12_000;

export function requestView(store: Store, r: QueryRequest, withSql = true) {
  const run = store.latestRun(r.id);
  return {
    id: r.id,
    batch: r.batchId,
    seq: r.seq,
    title: r.title,
    connection: r.connection,
    status: r.status,
    kind: statementKind(r.sql) ?? null,
    source: r.source,
    tags: r.tags,
    origin: r.origin,
    ...(withSql ? { sql: r.sql } : {}),
    comment: r.comment,
    outcome: r.outcome,
    lastRun: run ? runSummary(run) : null,
  };
}

export function runSummary(run: Run) {
  return {
    run: run.id,
    status: run.status,
    error: run.error,
    rows: run.rowCount,
    truncated: run.truncated,
    durationMs: run.durationMs,
    rowsExamined: run.rowsExamined,
    rowsSent: run.rowsSent,
    note: run.note,
    ...(run.pruned
      ? {
          rowsDropped: 'after the retention period; the summary above is what is left',
          ...(run.singleValue === null ? {} : { value: `${run.columns[0]} = ${run.singleValue}` }),
        }
      : {}),
    finishedAt: run.finishedAt,
  };
}

/** EXPLAIN FORMAT=TREE and FORMAT=JSON come back as one cell of text. */
export function planText(run: Run): string | undefined {
  if (run.columns.length !== 1 || run.rows.length !== 1) return undefined;
  if (!/^EXPLAIN$/i.test(run.columns[0] ?? '')) return undefined;
  return String(run.rows[0]?.[0] ?? '');
}

/** Rows from offset, each cell capped, or the plan as text. */
export function resultView(run: Run, offset: number, limit: number) {
  const plan = planText(run);
  if (plan !== undefined) {
    return {
      ...runSummary(run),
      plan:
        plan.length > PLAN_CAP
          ? `${plan.slice(0, PLAN_CAP)}\n… (plan cut at ${PLAN_CAP} characters)`
          : plan,
    };
  }
  const rows = run.rows.slice(offset, offset + limit).map(row => row.map(cell));
  return {
    ...runSummary(run),
    columns: run.columns,
    offset,
    rowsShown: rows.length,
    rowsKept: run.rows.length,
    data: rows,
  };
}

function cell(v: unknown): unknown {
  if (typeof v !== 'string' || v.length <= CELL_CAP) return v;
  return `${v.slice(0, CELL_CAP)}… (${v.length} characters)`;
}
