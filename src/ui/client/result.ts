// A run's result: a plan as text, rows as a table, and the numbers around them.
import { html, nothing } from 'lit';
import type { Run, RunSummary } from './api.js';

const num = (n: number) => n.toLocaleString('en-GB');

export const duration = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;

export function runMeta(run: RunSummary) {
  return html`<div class="meta small">
    <span class="status s-${run.status}">${run.status}</span>
    <span>${duration(run.durationMs)}</span>
    ${run.status === 'done' ? html`<span>${num(run.rowCount)} ${run.rowCount === 1 ? 'row' : 'rows'}</span>` : nothing}
    ${run.rowsExamined === null ? nothing : html`<span title="rows_examined from performance_schema">examined ${num(run.rowsExamined)}</span>`}
    <span class="muted">${new Date(run.finishedAt).toLocaleString('en-GB')}</span>
  </div>`;
}

/** EXPLAIN FORMAT=TREE and FORMAT=JSON come back as one cell of text. */
function planText(run: Run): string | undefined {
  if (run.columns.length !== 1 || run.rows.length !== 1 || !/^EXPLAIN$/i.test(run.columns[0] ?? ''))
    return undefined;
  const text = String(run.rows[0]?.[0] ?? '');
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const cell = (v: unknown) => (v === null ? html`<span class="null">NULL</span>` : String(v));

export function runBody(run: Run) {
  if (run.status !== 'done') return html`<pre class="error">${run.error ?? run.status}</pre>`;
  if (run.pruned) {
    // A one-cell number (a count) was kept when the rows went.
    const value =
      run.singleValue === null
        ? nothing
        : html`<pre class="plan">${run.columns[0]} = ${run.singleValue}</pre>`;
    return html`${value}
      <div class="note">The rows were dropped after the retention period.</div>`;
  }
  const plan = planText(run);
  if (plan !== undefined) return html`<pre class="plan">${plan}</pre>`;
  if (run.columns.length === 0) return html`<div class="muted small">No result set.</div>`;
  return html`
    ${
      run.truncated
        ? html`<div class="note">
            Showing the first ${num(run.rows.length)} of ${num(run.rowCount)} rows.
          </div>`
        : nothing
    }
    <div class="grid-wrap">
      <table class="grid">
        <thead>
          <tr>
            ${run.columns.map(c => html`<th>${c}</th>`)}
          </tr>
        </thead>
        <tbody>
          ${run.rows.map(
            row => html`<tr>
              ${row.map(v => html`<td>${cell(v)}</td>`)}
            </tr>`,
          )}
        </tbody>
      </table>
    </div>
  `;
}
