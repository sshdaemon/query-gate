// Warnings on a queued query: it still goes to the person, who decides. Refusals live in guard.ts.
import type { ConnectionConfig } from './config.js';
import { statementShape } from './guard.js';

export function lintStatement(sql: string, conn: ConnectionConfig | undefined): string[] {
  const { names, selectsAll } = statementShape(sql);
  const warnings: string[] = [];
  if (selectsAll) warnings.push('SELECT * reads every column: name the ones the question needs.');
  const hasWhere = names.includes('WHERE');
  for (const table of conn?.largeTables ?? []) {
    if (!hasWhere && names.includes(table.toUpperCase())) {
      warnings.push(
        `${table} is large and the query has no WHERE: add a date range or an indexed filter.`,
      );
    }
  }
  return warnings;
}
