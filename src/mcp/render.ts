// Text that may leave the history store: for decision logs, facts files, design notes and pull
// requests. Counts, timings and plans only, never rows, and nothing that names this tool.
import { numericCell, type QueryRequest, type Run } from '../core/store.js';
import { planText } from './views.js';

const PLAN_LINES = 40;

const num = (n: number) => n.toLocaleString('en-GB');
const day = (iso: string) => iso.slice(0, 10);

export function renderSummary(r: QueryRequest, run: Run): string {
  const lines = [`**${r.title}** (${r.connection}, ${day(run.finishedAt)}): ${outcome(run)}`];
  if (r.purpose) lines.push(`- Why: ${r.purpose}`);
  if (run.status === 'done') {
    const examined = run.rowsExamined === null ? '' : `, ${num(run.rowsExamined)} examined`;
    lines.push(
      `- ${num(run.rowCount)} ${run.rowCount === 1 ? 'row' : 'rows'}${examined}, ${duration(run.durationMs)}`,
    );
    const single = singleValue(run);
    if (single !== undefined) lines.push(`- Result: ${single}`);
    const plan = planText(run);
    if (plan !== undefined) {
      const all = plan.split('\n');
      const shown = all.slice(0, PLAN_LINES).join('\n');
      const more = all.length > PLAN_LINES ? `\n… ${all.length - PLAN_LINES} more lines` : '';
      lines.push('', '```text', shown + more, '```');
    }
  }
  if (run.note) lines.push(`- Note: ${run.note}`);
  return lines.join('\n');
}

/** One row for a facts table: | date | question | result | asked in |. */
export function renderFact(r: QueryRequest, run: Run): string {
  return `| ${day(run.finishedAt)} | ${cell(r.purpose ?? r.title)} | ${cell(factResult(run))} | ${cell(askedIn(r))} |`;
}

/** One table cell: no pipes, no line breaks. */
function cell(text: string): string {
  return text.replaceAll('|', '/').replaceAll(/\s*\n\s*/g, ' ');
}

function factResult(run: Run): string {
  if (run.status !== 'done') return outcome(run);
  const single = singleValue(run);
  const examined = run.rowsExamined === null ? '' : `, ${num(run.rowsExamined)} rows examined`;
  if (single !== undefined) return `${single}${examined}`;
  if (planText(run) !== undefined) return `plan captured${examined}, ${duration(run.durationMs)}`;
  return `${num(run.rowCount)} rows${examined}, ${duration(run.durationMs)}`;
}

/** A one-row, one-column number, such as a count. Text values never leave the store. */
function singleValue(run: Run): string | undefined {
  // After the retention period the rows are gone, but a one-cell number was kept.
  const value = run.pruned ? run.singleValue : numericCell(run);
  return value === undefined || value === null ? undefined : `${run.columns[0]} = ${value}`;
}

function askedIn(r: QueryRequest): string {
  const o = r.origin ?? {};
  const parts = ['ticket', 'finding', 'ledger']
    .map(k => o[k])
    .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
    .map(String);
  return parts.length > 0 ? parts.join(', ') : `query ${r.id}`;
}

function outcome(run: Run): string {
  if (run.status === 'done') return 'ran';
  return run.status === 'cancelled' ? 'cancelled' : `failed (${run.error ?? 'no reason given'})`;
}

function duration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}
