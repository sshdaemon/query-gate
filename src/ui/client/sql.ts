// SQL as the page shows it: laid out over lines and coloured. The person approves what they read,
// so the layout may only move whitespace; anything else falls back to the text as proposed.
import { html, type TemplateResult } from 'lit';
import { format } from 'sql-formatter';

const formatted = new Map<string, string>();

// MySQL starts a `--` comment only before whitespace; `5--1` is arithmetic. The formatter reads
// it as a comment, so such SQL keeps its own layout.
const DASHES_NOT_COMMENT = /--(?!\s|$)/;

export function formatSql(sql: string): string {
  let out = formatted.get(sql);
  if (out === undefined) {
    try {
      const pretty = DASHES_NOT_COMMENT.test(sql)
        ? sql
        : format(sql, { language: 'mysql', keywordCase: 'preserve', tabWidth: 2 });
      out = sameApartFromWhitespace(sql, pretty) ? pretty : sql;
    } catch {
      out = sql;
    }
    formatted.set(sql, out);
  }
  return out;
}

const strip = (s: string) => s.replaceAll(/\s+/g, '');

// Strings and quoted names must keep their inner whitespace too, so compare them as written.
// Comments are matched first only so a quote inside one doesn't pair with a real one.
const QUOTED =
  /(\/\*[\s\S]*?\*\/|--(?=\s|$)[^\n]*|#[^\n]*)|('(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`]|``)*`)/g;

const quotedParts = (s: string) =>
  [...s.matchAll(QUOTED)].flatMap(m => (m[2] === undefined ? [] : [m[2]]));

function sameApartFromWhitespace(a: string, b: string): boolean {
  if (strip(a) !== strip(b)) return false;
  const qa = quotedParts(a);
  const qb = quotedParts(b);
  return qa.length === qb.length && qa.every((q, i) => q === qb[i]);
}

const KEYWORDS = new Set(
  `select from where and or not in is null as on join inner left right outer cross straight_join
  group by order having limit offset union all distinct with recursive explain analyze format tree
  json desc describe show table tables columns index indexes status variables like case when then
  else end exists between asc count sum min max avg if ifnull coalesce use force ignore key for
  over partition rows range interval true false sql_big_result sql_small_result sql_no_cache`
    .split(/\s+/)
    .filter(Boolean),
);

const TOKEN =
  /(\/\*[\s\S]*?\*\/|--(?=\s|$)[^\n]*|#[^\n]*)|('(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*")|(`(?:[^`]|``)*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)/g;

/** The SQL as spans per token kind; text is never parsed as HTML. */
export function highlightSql(sql: string): (TemplateResult | string)[] {
  const parts: (TemplateResult | string)[] = [];
  let last = 0;
  for (const m of sql.matchAll(TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) parts.push(sql.slice(last, at));
    const [text, comment, str, name, num, word] = m;
    if (comment) parts.push(html`<span class="t-comment">${text}</span>`);
    else if (str) parts.push(html`<span class="t-string">${text}</span>`);
    else if (name) parts.push(html`<span class="t-name">${text}</span>`);
    else if (num) parts.push(html`<span class="t-number">${text}</span>`);
    else if (word && KEYWORDS.has(word.toLowerCase()))
      parts.push(html`<span class="t-keyword">${text}</span>`);
    else parts.push(text);
    last = at + text.length;
  }
  if (last < sql.length) parts.push(sql.slice(last));
  return parts;
}
