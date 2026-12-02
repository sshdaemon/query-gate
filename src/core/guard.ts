// Decides whether a statement is a single read-only query. The database session is also
// read-only with a time cap; this check refuses everything else before it gets there.

export type StatementKind = 'select' | 'explain' | 'explain-analyze' | 'show' | 'describe';

export type GuardResult = { ok: true; kind: StatementKind } | { ok: false; reason: string };

type Token =
  | { t: 'word'; v: string; upper: string }
  | { t: 'ident'; name: string } // `quoted identifier`, unquoted
  | { t: 'string' }
  | { t: 'number' }
  | { t: 'uservar'; v: string }
  | { t: 'sysvar' }
  | { t: 'sym'; v: string };

const FIRST_WORDS = new Set(['SELECT', 'WITH', 'EXPLAIN', 'DESCRIBE', 'DESC', 'SHOW', 'TABLE']);

// Words that change data, schema, session or server state. Refused anywhere outside
// strings and quoted identifiers, except as a column after "." or a function name listed below.
const FORBIDDEN_WORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'CREATE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'RENAME',
  'GRANT',
  'REVOKE',
  'LOAD',
  'HANDLER',
  'CALL',
  'DO',
  'SET',
  'LOCK',
  'UNLOCK',
  'KILL',
  'FLUSH',
  'RESET',
  'PURGE',
  'INSTALL',
  'UNINSTALL',
  'PREPARE',
  'EXECUTE',
  'DEALLOCATE',
  'INTO',
  'OUTFILE',
  'DUMPFILE',
  'SHUTDOWN',
  'RESTART',
  'CLONE',
  'IMPORT',
  'START',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'XA',
  'CHANGE',
  'STOP',
  'OPTIMIZE',
  'REPAIR',
  'ANALYZE',
  'CACHE',
  'SHARE',
  'SIGNAL',
  'RESIGNAL',
  'BINLOG',
  'HELP',
  'USE',
  'PROCEDURE',
]);

// Read-only string functions that share a name with a forbidden word.
const ALLOWED_AS_FUNCTION = new Set(['REPLACE', 'INSERT']);

const FORBIDDEN_FUNCTIONS = new Set([
  'SLEEP',
  'BENCHMARK',
  'GET_LOCK',
  'RELEASE_LOCK',
  'RELEASE_ALL_LOCKS',
  'IS_USED_LOCK',
  'LOAD_FILE',
  'MASTER_POS_WAIT',
  'SOURCE_POS_WAIT',
  'WAIT_FOR_EXECUTED_GTID_SET',
  'WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS',
]);

// Optimizer hints that would lift the session's time cap or change session settings.
const FORBIDDEN_HINTS = /\b(MAX_EXECUTION_TIME|SET_VAR|RESOURCE_GROUP)\b/i;

/**
 * The names a statement uses (unquoted words upper-cased, quoted names as written, lower-cased)
 * and whether it selects every column, for lints. Strings and comments never count.
 */
export function statementShape(sql: string): { names: string[]; selectsAll: boolean } {
  let tokens: Token[];
  try {
    tokens = tokenize(sql);
  } catch {
    return { names: [], selectsAll: false };
  }
  const names = tokens.flatMap(t => {
    if (t.t === 'word') return [t.upper];
    if (t.t === 'ident') return [t.name.toUpperCase()];
    return [];
  });
  // `*` right after SELECT, DISTINCT or a comma is "every column"; t.* counts too.
  const selectsAll = tokens.some((t, i) => {
    if (!isSym(t, '*')) return false;
    const prev = tokens[i - 1];
    return (
      isSym(prev, ',') ||
      isSym(prev, '.') ||
      (prev?.t === 'word' && (prev.upper === 'SELECT' || prev.upper === 'DISTINCT'))
    );
  });
  return { names, selectsAll };
}

/** What a statement does, worked out from its text; undefined when the guard refuses it. */
export function statementKind(sql: string): StatementKind | undefined {
  const check = checkStatement(sql);
  return check.ok ? check.kind : undefined;
}

export function checkStatement(sql: string): GuardResult {
  let tokens: Token[];
  try {
    tokens = tokenize(sql);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  const semi = tokens.findIndex(tok => tok.t === 'sym' && tok.v === ';');
  if (semi !== -1) {
    if (semi !== tokens.length - 1) return { ok: false, reason: 'Only one statement per query.' };
    tokens = tokens.slice(0, -1);
  }
  if (tokens.length === 0) return { ok: false, reason: 'The query is empty.' };

  const uservar = tokens.find(tok => tok.t === 'uservar');
  if (uservar) {
    return {
      ok: false,
      reason: `User variables (${(uservar as { v: string }).v}) aren't allowed: inline the value as a literal.`,
    };
  }

  let i = 0;
  while (isSym(tokens[i], '(')) i++;
  const first = tokens[i];
  if (!first || first.t !== 'word' || !FIRST_WORDS.has(first.upper)) {
    return {
      ok: false,
      reason: 'Only SELECT, WITH, EXPLAIN, SHOW, DESCRIBE and TABLE statements are allowed.',
    };
  }

  if (first.upper === 'SHOW') {
    // SHOW ... WHERE takes any expression, and max_execution_time doesn't cover SHOW.
    if (tokens.some(tok => tok.t === 'word' && tok.upper === 'WHERE')) {
      return {
        ok: false,
        reason: "SHOW ... WHERE isn't allowed: use LIKE, or query information_schema.",
      };
    }
    return noInto(tokens) ?? { ok: true, kind: 'show' };
  }
  // DESCRIBE and DESC are synonyms of EXPLAIN, ANALYZE and FORMAT included.
  if (first.upper === 'EXPLAIN' || first.upper === 'DESCRIBE' || first.upper === 'DESC') {
    let j = i + 1;
    let analyze = false;
    const at = tokens[j];
    if (at?.t === 'word' && at.upper === 'ANALYZE') {
      analyze = true;
      j++;
    }
    const fmt = tokens[j];
    if (fmt?.t === 'word' && fmt.upper === 'FORMAT') {
      if (!isSym(tokens[j + 1], '=') || tokens[j + 2]?.t !== 'word')
        return {
          ok: false,
          reason: `${first.upper} FORMAT must be FORMAT=TREE, JSON or TRADITIONAL.`,
        };
      j += 3;
    }
    const target = tokens[j];
    if (
      isSym(target, '(') ||
      (target?.t === 'word' && ['SELECT', 'WITH', 'TABLE'].includes(target.upper))
    ) {
      const rest = checkRest(tokens, j);
      if (!rest.ok) return rest;
      return { ok: true, kind: analyze ? 'explain-analyze' : 'explain' };
    }
    if (
      !analyze &&
      target &&
      (target.t === 'word' || target.t === 'ident') &&
      tokens.length - j <= 2
    ) {
      return { ok: true, kind: 'describe' };
    }
    return {
      ok: false,
      reason: `${first.upper} is only allowed on a table, or on SELECT, WITH or TABLE statements.`,
    };
  }
  return checkRest(tokens, i);
}

function checkRest(tokens: Token[], from: number): GuardResult {
  for (let k = from; k < tokens.length; k++) {
    const tok = tokens[k]!;
    const isCall = isSym(tokens[k + 1], '(');
    // MySQL runs `SLEEP`(1) as the built-in, quotes or not.
    if (tok.t === 'ident' && isCall && FORBIDDEN_FUNCTIONS.has(tok.name.toUpperCase()))
      return { ok: false, reason: `${tok.name.toUpperCase()}() isn't allowed.` };
    if (tok.t !== 'word') continue;
    if (isSym(tokens[k - 1], '.')) continue; // qualified name such as t.update
    if (isCall && FORBIDDEN_FUNCTIONS.has(tok.upper))
      return { ok: false, reason: `${tok.upper}() isn't allowed.` };
    if (FORBIDDEN_WORDS.has(tok.upper)) {
      if (isCall && ALLOWED_AS_FUNCTION.has(tok.upper)) continue;
      if (isReadOnlyPhrase(tokens, k)) continue;
      return {
        ok: false,
        reason: `"${tok.v}" isn't allowed: queries may only read. A column with that name can be written t.${tok.v} or in backquotes.`,
      };
    }
  }
  return { ok: true, kind: 'select' };
}

/** USE INDEX (...) hints and CHARACTER SET in CONVERT/CAST read nothing new and change nothing. */
function isReadOnlyPhrase(tokens: Token[], k: number): boolean {
  const word = (i: number) => {
    const t = tokens[i];
    return t?.t === 'word' ? t.upper : undefined;
  };
  const here = word(k);
  if (here === 'USE') return word(k + 1) === 'INDEX' || word(k + 1) === 'KEY';
  if (here === 'SET') return word(k - 1) === 'CHARACTER';
  return false;
}

function noInto(tokens: Token[]): GuardResult | undefined {
  const into = tokens.find(
    tok => tok.t === 'word' && ['INTO', 'OUTFILE', 'DUMPFILE'].includes(tok.upper),
  );
  return into ? { ok: false, reason: `"${(into as { v: string }).v}" isn't allowed.` } : undefined;
}

function isSym(tok: Token | undefined, v: string): boolean {
  return tok?.t === 'sym' && tok.v === v;
}

function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // -- comment (MySQL needs whitespace or end of input after the dashes)
    if (c === '-' && sql[i + 1] === '-' && (i + 2 >= n || /\s/.test(sql[i + 2]!))) {
      i = skipLine(sql, i);
      continue;
    }
    if (c === '#') {
      i = skipLine(sql, i);
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw new Error('Unclosed /* comment.');
      const body = sql.slice(i + 2, end);
      // /*! ... */ is executed by MySQL, so it isn't a comment at all.
      if (body.startsWith('!')) throw new Error("Executable comments (/*! ... */) aren't allowed.");
      if (body.startsWith('+') && FORBIDDEN_HINTS.test(body)) {
        throw new Error(
          "Optimizer hints that change the time cap or session settings aren't allowed.",
        );
      }
      i = end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(sql, i, c, true);
      out.push({ t: 'string' });
      continue;
    }
    if (c === '`') {
      const start = i;
      i = skipQuoted(sql, i, '`', false);
      out.push({ t: 'ident', name: sql.slice(start + 1, i - 1).replaceAll('``', '`') });
      continue;
    }
    if (c === '@') {
      if (sql[i + 1] === '@') {
        i += 2;
        while (i < n && /[A-Za-z0-9_$.]/.test(sql[i]!)) i++;
        out.push({ t: 'sysvar' });
        continue;
      }
      const start = i;
      i++;
      if (sql[i] === '`' || sql[i] === "'" || sql[i] === '"')
        i = skipQuoted(sql, i, sql[i]!, sql[i] !== '`');
      else while (i < n && /[A-Za-z0-9_$.]/.test(sql[i]!)) i++;
      out.push({ t: 'uservar', v: sql.slice(start, i) });
      continue;
    }
    if (/[0-9]/.test(c)) {
      while (i < n && /[0-9A-Za-z_.]/.test(sql[i]!)) i++;
      out.push({ t: 'number' });
      continue;
    }
    if (/[A-Za-z_$]/.test(c) || c.codePointAt(0)! > 127) {
      const start = i;
      while (i < n && (/[A-Za-z0-9_$]/.test(sql[i]!) || sql.codePointAt(i)! > 127)) i++;
      const v = sql.slice(start, i);
      // _utf8mb4'text' and N'text' style introducers are part of a string literal.
      if (sql[i] === "'" && (v.startsWith('_') || /^[NnXxBb]$/.test(v))) {
        i = skipQuoted(sql, i, "'", true);
        out.push({ t: 'string' });
        continue;
      }
      out.push({ t: 'word', v, upper: v.toUpperCase() });
      continue;
    }
    out.push({ t: 'sym', v: c });
    i++;
  }
  return out;
}

function skipLine(sql: string, i: number): number {
  const nl = sql.indexOf('\n', i);
  return nl === -1 ? sql.length : nl + 1;
}

function skipQuoted(sql: string, i: number, q: string, backslash: boolean): number {
  let k = i + 1;
  while (k < sql.length) {
    const ch = sql[k]!;
    if (backslash && ch === '\\') {
      k += 2;
      continue;
    }
    if (ch === q) {
      if (sql[k + 1] === q) {
        k += 2;
        continue;
      }
      return k + 1;
    }
    k++;
  }
  throw new Error(`Unclosed ${q} quote.`);
}
