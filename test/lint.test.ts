import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../src/core/config.js';
import { lintStatement } from '../src/core/lint.js';

const conn = parseConfig({
  connections: { main: { host: 'h', user: 'u', database: 'd', largeTables: ['orders'] } },
}).connections.main!;

describe('lintStatement', () => {
  it('warns about SELECT *, in any form', () => {
    for (const sql of [
      'SELECT * FROM t WHERE id = 1',
      'SELECT DISTINCT * FROM t',
      'SELECT a, * FROM t',
      'SELECT t.* FROM t',
    ]) {
      assert.match(lintStatement(sql, conn).join(), /SELECT \*/, sql);
    }
    assert.deepEqual(lintStatement('SELECT COUNT(*) FROM t', conn), []);
    assert.deepEqual(lintStatement("SELECT 'a * b' FROM t", conn), []);
  });

  it('warns about a large table with no WHERE', () => {
    assert.match(lintStatement('SELECT COUNT(id) FROM orders', conn).join(), /orders is large/);
    assert.match(lintStatement('SELECT COUNT(id) FROM `orders`', conn).join(), /orders is large/);
    assert.deepEqual(
      lintStatement("SELECT COUNT(id) FROM orders WHERE created_at >= '2026-01-01'", conn),
      [],
    );
    assert.deepEqual(lintStatement('SELECT COUNT(id) FROM customers', conn), []);
    assert.deepEqual(lintStatement("SELECT 'orders' FROM customers", conn), []);
  });

  it('warns about nothing without large tables configured', () => {
    assert.deepEqual(lintStatement('SELECT COUNT(id) FROM orders', undefined), []);
  });
});
