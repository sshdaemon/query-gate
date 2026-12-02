// Runs against a real MySQL when these are set; skipped otherwise:
//   QG_TEST_MYSQL=user:password@host:port
//   QG_TEST_MYSQL_CA=<the server's CA, PEM>  QG_TEST_MYSQL_NAME=<the name on its certificate>
// It creates and drops its own scratch database, qg_test.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';
import { parseConfig } from '../src/core/config.js';
import { MysqlRunner } from '../src/ui/runner.js';
import { isPortOpen } from '../src/ui/tunnel.js';

const target = process.env.QG_TEST_MYSQL?.match(/^([^:]+):(.*)@([^:]+):(\d+)$/);
const ca = process.env.QG_TEST_MYSQL_CA;
const servername = process.env.QG_TEST_MYSQL_NAME;
const ready = Boolean(target && ca && servername);

const freePort = () =>
  new Promise<number>(resolve => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
const HEAVY =
  'WITH RECURSIVE n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 1000) SELECT COUNT(*) FROM n a, n b, n c';

describe(
  'MysqlRunner',
  { skip: ready ? false : 'set QG_TEST_MYSQL, QG_TEST_MYSQL_CA and QG_TEST_MYSQL_NAME' },
  async () => {
    const [, user, password, host, port] = target ?? [];
    const tunnelPort = await freePort();
    const common = { user, database: 'qg_test', maxExecutionMs: 1500, rowCap: 100 };
    const config = parseConfig({
      connections: {
        local: { ...common, host, port: Number(port), tls: { ca, servername } },
        plain: { ...common, host, port: Number(port) },
        misnamed: {
          ...common,
          host,
          port: Number(port),
          tls: { ca, servername: 'not.the.server' },
        },
        // A stand-in for cloudflared: prints a sign-in link, then forwards its port to MySQL.
        tunnelled: {
          ...common,
          host: '127.0.0.1',
          port: tunnelPort,
          tls: { ca, servername },
          tunnel: {
            command: [
              process.execPath,
              '-e',
              `const net = require('node:net');
               console.log('open https://login.example.com/cli to sign in');
               net.createServer(c => { const u = net.connect(${Number(port)}, '${host}'); c.pipe(u).pipe(c);
                 u.on('error', () => c.destroy()); c.on('error', () => u.destroy()); })
                 .listen(${tunnelPort}, '127.0.0.1');`,
            ],
          },
        },
      },
      dataDir: mkdtempSync(join(tmpdir(), 'qg-runner-')),
    });
    const runner = new MysqlRunner(config);

    before(async () => {
      const admin = await mysql.createConnection({ host, port: Number(port), user, password });
      await admin.query('CREATE DATABASE IF NOT EXISTS qg_test');
      await admin.query('CREATE TABLE IF NOT EXISTS qg_test.t (a INT)');
      await admin.query('INSERT INTO qg_test.t VALUES (1), (2)');
      await admin.end();
      await runner.connect('local', password!);
    });

    after(async () => {
      await runner.stop();
      const admin = await mysql.createConnection({ host, port: Number(port), user, password });
      await admin.query('DROP DATABASE IF EXISTS qg_test');
      await admin.end();
    });

    it('runs a query and counts what it examined', async () => {
      const res = await runner.run('SELECT a FROM t ORDER BY a');
      assert.equal(res.status, 'done');
      assert.deepEqual(res.columns, ['a']);
      assert.deepEqual(res.rows, [[1], [2]]);
      assert.equal(res.rowsSent, 2);
      assert.ok(res.rowsExamined === null || res.rowsExamined >= 2);
    });

    it('keeps only the first rows up to the cap, and counts the rest', async () => {
      const res = await runner.run(
        'WITH RECURSIVE n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 900) SELECT x FROM n',
      );
      assert.equal(res.rows.length, 100);
      assert.equal(res.rowCount, 900);
      assert.equal(res.truncated, true);
    });

    it('runs in a read-only session, even for a statement that got past the guard', async () => {
      const res = await runner.run('INSERT INTO t VALUES (3)');
      assert.equal(res.status, 'failed');
      assert.match(res.error ?? '', /READ ONLY/i);
    });

    it('stops a query at the time cap', async () => {
      const res = await runner.run(HEAVY);
      assert.equal(res.status, 'failed');
      assert.match(res.error ?? '', /time cap/);
      assert.ok(res.durationMs < 5000);
    });

    it('cancels a running query', async () => {
      const running = runner.run(HEAVY);
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(await runner.cancel(), true);
      const res = await running;
      assert.equal(res.status, 'cancelled');
      assert.equal((await runner.run('SELECT 1')).status, 'done'); // the connection survives a cancel
    });

    it('forgets the connection and password on stop', async () => {
      await runner.stop();
      assert.equal(runner.status().state, 'disconnected');
      await assert.rejects(runner.run('SELECT 1'), /Not connected/);
      await assert.rejects(runner.reconnect(), /connect with the password/);
      await runner.connect('local', password!);
    });

    it('connects without TLS when the connection sets none, over a port it found open', async () => {
      const other = new MysqlRunner(config);
      await other.connect('plain', password!);
      assert.equal((await other.run('SELECT 1')).status, 'done');
      await other.stop();
      assert.equal(await isPortOpen(host!, Number(port)), true); // never stops what it didn't start
    });

    it('refuses a server whose certificate names another host', async () => {
      const other = new MysqlRunner(config);
      await assert.rejects(
        other.connect('misnamed', password!),
        /not\.the\.server|altnames|Hostname/i,
      );
    });

    it('refuses a server that offers no TLS, before sending the password', async () => {
      // A bare listener in place of the server: it never offers TLS.
      const fakePort = await freePort();
      const seen: Buffer[] = [];
      const fake = createServer(sock => {
        // A minimal MySQL greeting without the SSL capability flag.
        const body = Buffer.concat([
          Buffer.from([10]),
          Buffer.from('8.0.0\0'),
          Buffer.alloc(4, 1),
          Buffer.from('abcdefgh\0'),
          Buffer.from([0x00, 0x82]),
          Buffer.from([33]),
          Buffer.from([2, 0]),
          Buffer.from([0x0f, 0x80]),
          Buffer.from([21]),
          Buffer.alloc(10),
          Buffer.from('abcdefghijkl\0'),
          Buffer.from('caching_sha2_password\0'),
        ]);
        const head = Buffer.alloc(4);
        head.writeUIntLE(body.length, 0, 3);
        sock.write(Buffer.concat([head, body]));
        sock.on('data', d => seen.push(d));
        sock.on('error', () => {}); // the client hangs up once it sees no TLS
      }).listen(fakePort, '127.0.0.1');
      try {
        const fakeConfig = parseConfig({
          connections: {
            fake: { ...common, host: '127.0.0.1', port: fakePort, tls: { ca, servername } },
          },
          dataDir: mkdtempSync(join(tmpdir(), 'qg-runner-')),
        });
        await assert.rejects(
          new MysqlRunner(fakeConfig).connect('fake', password!),
          /does not support secure connection/,
        );
        assert.ok(
          !Buffer.concat(seen).includes(Buffer.from(password!)),
          'the password reached the fake server',
        );
      } finally {
        fake.close();
      }
    });

    it('reads quotes the way the guard does, whatever sql_mode the server has', async () => {
      const admin = await mysql.createConnection({ host, port: Number(port), user, password });
      const [[{ m }]] = (await admin.query('SELECT @@GLOBAL.sql_mode AS m')) as unknown as [
        [{ m: string }],
      ];
      const other = new MysqlRunner(config);
      try {
        await admin.query(
          "SET GLOBAL sql_mode = CONCAT_WS(',', NULLIF(@@GLOBAL.sql_mode, ''), 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES')",
        );
        await other.connect('local', password!);
      } finally {
        await admin.query('SET GLOBAL sql_mode = ?', [m]);
        await admin.end();
      }
      try {
        const mode = await other.run('SELECT @@SESSION.sql_mode');
        assert.doesNotMatch(String(mode.rows[0]?.[0]), /ANSI_QUOTES|NO_BACKSLASH_ESCAPES/);
        // Under ANSI_QUOTES this would call SLEEP; read as a string it is a syntax error.
        assert.equal((await other.run('SELECT "SLEEP"(0.3) AS a')).status, 'failed');
      } finally {
        await other.stop();
      }
    });

    it('keeps its connection when a new connect fails', async () => {
      await assert.rejects(runner.connect('local', 'wrong password'));
      assert.equal(runner.status().state, 'connected');
      assert.equal((await runner.run('SELECT 1')).status, 'done');
    });

    it('settles a running query when stopped, through its own tunnel', async () => {
      const other = new MysqlRunner(config);
      await other.connect('tunnelled', password!);
      const running = other.run(HEAVY);
      await new Promise(resolve => setTimeout(resolve, 300));
      await other.stop();
      const res = await running;
      assert.equal(res.status, 'cancelled');
      assert.equal(other.status().busy, false);
      // Its tunnel is gone too, so the next test can open the port again.
      for (let i = 0; i < 50 && (await isPortOpen('127.0.0.1', tunnelPort)); i++)
        await new Promise(resolve => setTimeout(resolve, 100));
    });

    it('starts its own tunnel, picks up the sign-in link, and stops only that tunnel', async () => {
      const other = new MysqlRunner(config);
      await other.connect('tunnelled', password!);
      assert.equal(other.status().tunnel?.signInUrl, 'https://login.example.com/cli');
      assert.equal((await other.run('SELECT 1')).status, 'done');
      await other.stop();
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(await isPortOpen('127.0.0.1', tunnelPort), false);
      assert.equal(await isPortOpen(host!, Number(port)), true); // the server it reached is untouched
    });
  },
);
