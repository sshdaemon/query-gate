// How the page lays out SQL: only whitespace may move, since the person approves what they read.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatSql, highlightSql } from '../src/ui/client/sql.js';

const strip = (s: string) => s.replaceAll(/\s+/g, '');

describe('formatSql', () => {
  it('spreads a long statement over lines and changes nothing else', () => {
    const sql =
      "SELECT /*+ JOIN_ORDER(a, b) INDEX(b PRIMARY) */ COUNT(DISTINCT `b`.`id`) AS `count` FROM `a` `a` INNER JOIN `b` `b` ON `b`.`a_id` = `a`.`id` AND `b`.`start_date` > NOW() WHERE `a`.`id` IN (SELECT a_id FROM c WHERE c.k = 'x') AND (`b`.`status` = 'ok' OR `b`.`price` = 0)";
    const out = formatSql(sql);
    assert.ok(out.split('\n').length > 5, out);
    assert.equal(strip(out), strip(sql));
    assert.match(out, /\/\*\+ JOIN_ORDER\(a, b\) INDEX\(b PRIMARY\) \*\//);
  });

  it('keeps the whitespace inside strings and quoted names', () => {
    const sql = "SELECT `a  b` FROM t WHERE name = 'two  spaces' AND note = 'tab\there'";
    const out = formatSql(sql);
    assert.ok(out.includes("'two  spaces'"));
    assert.ok(out.includes('`a  b`'));
    assert.ok(out.includes("'tab\there'"));
  });

  it('keeps `--` before a non-space as code, the way MySQL runs it', () => {
    const sql = 'SELECT 5--1, secret FROM t';
    assert.equal(formatSql(sql), sql);
    const comments = highlightSql(sql).filter(
      p => typeof p !== 'string' && p.strings.join('').includes('t-comment'),
    );
    assert.deepEqual(comments, []);
    const real = highlightSql('SELECT 1 -- note\nFROM t').filter(
      p => typeof p !== 'string' && p.strings.join('').includes('t-comment'),
    );
    assert.equal(real.length, 1);
  });

  it("isn't thrown by a quote inside a comment", () => {
    const sql = "SELECT a FROM t -- it's\nWHERE x = 'p  q'";
    const out = formatSql(sql);
    assert.notEqual(out, sql);
    assert.ok(out.includes("'p  q'"));
  });

  it('shows the text as proposed when it cannot lay it out', () => {
    const sql = 'SELECT ( FROM';
    assert.equal(strip(formatSql(sql)), strip(sql));
  });
});
