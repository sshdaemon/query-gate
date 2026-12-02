import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkStatement } from '../src/core/guard.js';

const allowed: [string, string][] = [
  ['SELECT 1', 'select'],
  ['select id, name from t where x = 1;', 'select'],
  ['(SELECT 1) UNION (SELECT 2)', 'select'],
  ['WITH c AS (SELECT 1 AS a) SELECT a FROM c', 'select'],
  ["SELECT REPLACE(name, 'a', 'b'), INSERT('abc', 1, 1, 'x') FROM t", 'select'],
  ['SELECT t.`update`, t.update, t.delete FROM t', 'select'],
  ["SELECT 'DELETE FROM x; DROP TABLE y' AS s", 'select'],
  ['SELECT `insert` FROM `drop`', 'select'],
  ['SELECT @@max_execution_time', 'select'],
  ['SELECT 1 -- DELETE\n', 'select'],
  ['SELECT 1 # UPDATE', 'select'],
  ['SELECT /* drop */ 1', 'select'],
  ['SELECT /*+ NO_INDEX(t idx) */ * FROM t', 'select'],
  ["SELECT _utf8mb4'set' COLLATE utf8mb4_bin", 'select'],
  ['SELECT 1-1', 'select'],
  ['TABLE t', 'select'],
  ['SELECT * FROM t ORDER BY id DESC LIMIT 10', 'select'],
  ['EXPLAIN SELECT 1', 'explain'],
  ['EXPLAIN FORMAT=TREE SELECT * FROM t', 'explain'],
  ['explain format = json with c as (select 1) select * from c', 'explain'],
  ['EXPLAIN ANALYZE SELECT * FROM t', 'explain-analyze'],
  ['EXPLAIN ANALYZE FORMAT=TREE SELECT 1', 'explain-analyze'],
  ['DESCRIBE SELECT 1', 'explain'],
  ['DESCRIBE ANALYZE SELECT * FROM t', 'explain-analyze'],
  ['DESC FORMAT=TREE SELECT * FROM t', 'explain'],
  ['SELECT `sleep` FROM t', 'select'],
  ['EXPLAIN t', 'describe'],
  ['DESCRIBE t', 'describe'],
  ['DESC `t` id', 'describe'],
  ['SHOW CREATE TABLE orders', 'show'],
  ['SHOW INDEX FROM orders', 'show'],
  ['SHOW SESSION STATUS LIKE "Handler%"', 'show'],
  ['SELECT * FROM t USE INDEX (a) WHERE x = 1', 'select'],
  ['SELECT * FROM t FORCE INDEX (a) IGNORE KEY (b)', 'select'],
  ['SELECT CONVERT(x, CHAR CHARACTER SET utf8mb4) FROM t', 'select'],
  ['SELECT t.start, `change` FROM t', 'select'],
];

const refused: string[] = [
  '',
  '   ',
  'DELETE FROM t',
  'UPDATE t SET a = 1',
  'INSERT INTO t VALUES (1)',
  'REPLACE INTO t VALUES (1)',
  'DROP TABLE t',
  'CREATE TABLE x (a int)',
  'ALTER TABLE t ADD c int',
  'TRUNCATE t',
  'SET SESSION max_execution_time = 0',
  'SET @x = 1',
  'SELECT 1; DELETE FROM t',
  'SELECT 1; SELECT 2',
  'WITH c AS (SELECT 1) DELETE FROM t',
  'WITH c AS (SELECT 1) UPDATE t SET a = 1',
  'SELECT * FROM t FOR UPDATE',
  'SELECT * FROM t FOR SHARE',
  'SELECT * FROM t LOCK IN SHARE MODE',
  "SELECT * FROM t INTO OUTFILE '/tmp/x'",
  'SELECT a INTO @v FROM t',
  'SELECT * FROM t WHERE id = @id',
  "SELECT * FROM t WHERE id = @'id'",
  'SELECT @x := 1',
  'SELECT SLEEP(10)',
  'SELECT sleep (10)',
  'SELECT GET_LOCK("a", 1)',
  'SELECT BENCHMARK(1000000, MD5(1))',
  "SELECT LOAD_FILE('/etc/passwd')",
  'SELECT /*!50000 1; DELETE FROM t */',
  'SELECT /*+ MAX_EXECUTION_TIME(1000000) */ * FROM t',
  'SELECT /*+ SET_VAR(sort_buffer_size = 16M) */ * FROM t',
  'EXPLAIN DELETE FROM t',
  'EXPLAIN ANALYZE UPDATE t SET a = 1',
  'EXPLAIN FOR CONNECTION 12',
  'ANALYZE TABLE t',
  'OPTIMIZE TABLE t',
  'CALL p()',
  'DO SLEEP(1)',
  'HANDLER t OPEN',
  'LOAD DATA INFILE "x" INTO TABLE t',
  'START TRANSACTION',
  'KILL 12',
  'USE other_db',
  "SELECT 'unclosed",
  'SELECT /* unclosed',
  'SHOW TABLES INTO OUTFILE "x"',
  'SELECT * FROM t PROCEDURE ANALYSE()',
  'SHOW TABLES WHERE SLEEP(100) = 0',
  "SHOW DATABASES WHERE GET_LOCK('x', 100)",
  'SHOW TABLES WHERE (SELECT COUNT(*) FROM a, a b) > 0',
  'SELECT 1 FROM t USE other',
  'SET CHARACTER SET utf8mb4',
  "DESCRIBE ANALYZE SELECT SLEEP(1), GET_LOCK('qg', 1)",
  'DESC FORMAT=TREE SELECT 1 FROM dual FOR UPDATE',
  'DESC ANALYZE SELECT BENCHMARK(1, 1)',
  'DESCRIBE FORMAT=JSON DELETE FROM t',
  "SELECT `GET_LOCK`('qg', 1) AS l",
  'SELECT `SLEEP`(0.2)',
  'SELECT `sleep` (1)',
];

describe('checkStatement', () => {
  for (const [sql, kind] of allowed) {
    it(`allows ${sql}`, () => assert.deepEqual(checkStatement(sql), { ok: true, kind }));
  }

  for (const sql of refused) {
    it(`refuses ${JSON.stringify(sql)}`, () => assert.equal(checkStatement(sql).ok, false));
  }

  it('says why a user variable is refused', () => {
    const res = checkStatement('SELECT * FROM t WHERE id = @id');
    assert.ok(!res.ok && res.reason.includes('literal'));
  });
});
