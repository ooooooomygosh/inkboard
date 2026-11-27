// node --test node/
// The D1 HTTP shim against a local fake of the D1 HTTP API. Response bodies follow what the real API
// returns (result[] of { results, success, meta }, errors[] with code 7500 for SQL errors).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createD1Http, isReadOnly, splitStatements, toParam } from './d1http.mjs';

const meta = (extra = {}) => ({ served_by_region: 'OC', duration: 0.1, changes: 0, last_row_id: 0, changed_db: false, size_after: 8192, rows_read: 1, rows_written: 0, ...extra });
let server, base, requests, reply;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const r = { method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: JSON.parse(body || 'null') };
      requests.push(r);
      const out = reply(r);
      if (out === 'hang') return;
      res.writeHead(out.status || 200, { 'Content-Type': 'application/json', ...(out.headers || {}) });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/client/v4`;
});
after(() => server.close());
beforeEach(() => { requests = []; reply = () => ok([{ results: [], success: true, meta: meta() }]); });

const ok = (result) => ({ body: { result, errors: [], messages: [], success: true } });
const fail = (status, code, message) => ({ status, body: { result: [], success: false, errors: [{ code, message }], messages: [] } });
const make = (o = {}) => createD1Http({ accountId: 'acc', databaseId: 'db1', apiToken: 'tok', baseUrl: base, retries: 2, log: () => {}, ...o });

test('all() posts {sql, params} to /query with the token and returns the D1Result shape', async () => {
  reply = () => ok([{ results: [{ key: 'a', n: 1 }], success: true, meta: meta() }]);
  const db = make();
  const r = await db.prepare('SELECT key, n FROM kv WHERE key = ?').bind('a').all();
  assert.deepEqual(r.results, [{ key: 'a', n: 1 }]);
  assert.equal(r.success, true);
  assert.equal(r.meta.rows_read, 1);
  const q = requests[0];
  assert.equal(q.method, 'POST');
  assert.equal(q.url, '/client/v4/accounts/acc/d1/database/db1/query');
  assert.equal(q.auth, 'Bearer tok');
  assert.equal(q.type, 'application/json');
  assert.deepEqual(q.body, { sql: 'SELECT key, n FROM kv WHERE key = ?', params: ['a'] });
});

test('no params: the params field is left out', async () => {
  await make().prepare('SELECT 1').all();
  assert.deepEqual(requests[0].body, { sql: 'SELECT 1' });
});

test('first(): row, column, empty, missing column', async () => {
  const db = make();
  reply = () => ok([{ results: [{ json: '{"a":1}', updated_at: 't' }, { json: 'x', updated_at: 'u' }], success: true, meta: meta() }]);
  assert.deepEqual(await db.prepare('SELECT json, updated_at FROM kv').first(), { json: '{"a":1}', updated_at: 't' });
  assert.equal(await db.prepare('SELECT json, updated_at FROM kv').first('updated_at'), 't');
  await assert.rejects(db.prepare('SELECT json FROM kv').first('nope'), /D1_COLUMN_NOTFOUND: Column not found \(nope\)/);
  reply = () => ok([{ results: [], success: true, meta: meta() }]);
  assert.equal(await db.prepare('SELECT json FROM kv WHERE 0').first(), null);
  assert.equal(await db.prepare('SELECT json FROM kv WHERE 0').first('json'), null);
});

test('run() returns the same D1Result shape with meta', async () => {
  reply = () => ok([{ results: [], success: true, meta: meta({ changes: 1, changed_db: true, rows_written: 1 }) }]);
  const r = await make().prepare('UPDATE kv SET json = ? WHERE key = ?').bind('{}', 'k').run();
  assert.equal(r.success, true);
  assert.deepEqual(r.results, []);
  assert.equal(r.meta.changes, 1);
});

test('raw() uses /raw; columnNames puts the header row first', async () => {
  reply = () => ok([{ results: { columns: ['a', 'a'], rows: [[1, 2], [3, 4]] }, success: true, meta: meta() }]);
  const db = make();
  assert.deepEqual(await db.prepare('SELECT 1 AS a, 2 AS a').raw(), [[1, 2], [3, 4]]);
  assert.deepEqual(await db.prepare('SELECT 1 AS a, 2 AS a').raw({ columnNames: true }), [['a', 'a'], [1, 2], [3, 4]]);
  assert.equal(requests[0].url, '/client/v4/accounts/acc/d1/database/db1/raw');
});

test('bind() converts values like the Workers binding', () => {
  assert.equal(toParam(null), null);
  assert.equal(toParam('x'), 'x');
  assert.equal(toParam(''), '');
  assert.equal(toParam(1), 1);
  assert.equal(toParam(-0.5), -0.5);
  assert.equal(toParam(NaN), null);
  assert.equal(toParam(Infinity), null);
  assert.equal(toParam(true), 1);
  assert.equal(toParam(false), 0);
  assert.deepEqual(toParam(new Uint8Array([1, 2, 255])), [1, 2, 255]);
  assert.deepEqual(toParam(new Uint8Array([9, 1, 2]).subarray(1)), [1, 2]);
  assert.deepEqual(toParam(new Uint8Array([7, 8]).buffer), [7, 8]);
  assert.throws(() => toParam(undefined), /D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'/);
  assert.throws(() => toParam({ a: 1 }), /D1_TYPE_ERROR: Type 'object' not supported/);
  assert.throws(() => toParam(5n), /D1_TYPE_ERROR: Type 'bigint' not supported/);
});

test('bind(undefined) throws synchronously and sends nothing', () => {
  assert.throws(() => make().prepare('SELECT ?').bind(undefined), /D1_TYPE_ERROR/);
  assert.equal(requests.length, 0);
});

test('bound values reach the API with their JSON types', async () => {
  await make().prepare('INSERT INTO t VALUES (?,?,?,?,?)').bind(1, 2.5, null, 'a', true).run();
  assert.deepEqual(requests[0].body.params, [1, 2.5, null, 'a', 1]);
});

test('a prepared statement can be bound twice independently', async () => {
  const db = make();
  const st = db.prepare('SELECT ?');
  await st.bind(1).all();
  await st.bind(2).all();
  assert.deepEqual(requests.map((r) => r.body.params), [[1], [2]]);
});

test('batch() sends one request with every statement and returns one D1Result per statement', async () => {
  reply = (r) => ok(r.body.batch.map((s, i) => ({ results: i === 1 ? [{ v: 2 }] : [], success: true, meta: meta({ changes: i === 0 ? 1 : 0 }) })));
  const db = make();
  const out = await db.batch([
    db.prepare('INSERT INTO kv (key, json, updated_at) VALUES (?,?,?)').bind('k', '{}', 't'),
    db.prepare('SELECT ? AS v').bind(2),
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { batch: [{ sql: 'INSERT INTO kv (key, json, updated_at) VALUES (?,?,?)', params: ['k', '{}', 't'] }, { sql: 'SELECT ? AS v', params: [2] }] });
  assert.equal(out.length, 2);
  assert.equal(out[0].meta.changes, 1);
  assert.deepEqual(out[1].results, [{ v: 2 }]);
  assert.equal(db.stats.statements, 2);
  assert.equal(db.stats.writes, 1);
  assert.equal(db.stats.reads, 1);
  assert.equal(db.stats.requests, 1);
});

test('batch() of one statement still returns an array', async () => {
  const db = make();
  const out = await db.batch([db.prepare('DELETE FROM kv WHERE key = ?').bind('k')]);
  assert.equal(out.length, 1);
});

test('batch(): a failing statement fails the whole call, no partial results', async () => {
  reply = () => fail(400, 7500, 'no such table: nope: SQLITE_ERROR');
  const db = make();
  await assert.rejects(db.batch([db.prepare('INSERT INTO kv VALUES (?,?,?)').bind('k', '{}', 't'), db.prepare('SELECT * FROM nope')]), /^Error: D1_ERROR: no such table: nope: SQLITE_ERROR$/);
  assert.equal(requests.length, 1, 'a batch with writes is not retried');
});

test('batch([]) is an error, like the binding', async () => {
  await assert.rejects(make().batch([]), /No SQL statements detected/);
  assert.equal(requests.length, 0);
});

test('SQL errors become D1_ERROR, API errors D1_HTTP_ERROR with the status', async () => {
  const db = make();
  reply = () => fail(400, 7500, 'Wrong number of parameter bindings for SQL query.');
  await assert.rejects(db.prepare('SELECT ?, ?').bind(1).all(), /^Error: D1_ERROR: Wrong number of parameter bindings/);
  reply = () => fail(401, 10000, 'Authentication error');
  await assert.rejects(db.prepare('SELECT 1').all(), (e) => /D1_HTTP_ERROR: 401 Authentication error/.test(e.message) && e.status === 401 && !e.message.includes('tok'));
  reply = () => ({ status: 502, body: '<html>bad gateway</html>' });
  await assert.rejects(make({ retries: 0 }).prepare('SELECT 1').all(), /D1_HTTP_ERROR: 502/);
});

test('exec() runs several statements in one request and returns {count, duration}', async () => {
  reply = () => ok([{ results: [], success: true, meta: meta({ duration: 1.5 }) }, { results: [], success: true, meta: meta({ duration: 2 }) }]);
  const r = await make().exec('CREATE TABLE a (x);\nINSERT INTO a VALUES (1)');
  assert.deepEqual(r, { count: 2, duration: 3.5 });
  assert.deepEqual(requests[0].body, { sql: 'CREATE TABLE a (x);\nINSERT INTO a VALUES (1)' });
  reply = () => fail(400, 7500, 'no such table: nope: SQLITE_ERROR');
  await assert.rejects(make().exec('SELECT * FROM nope'), /^Error: D1_EXEC_ERROR: no such table/);
});

test('reads are retried on 5xx and network errors; writes are not', async () => {
  let n = 0;
  reply = () => (++n < 3 ? { status: 503, body: 'busy' } : ok([{ results: [{ a: 1 }], success: true, meta: meta() }]));
  const db = make();
  assert.deepEqual((await db.prepare('SELECT 1 AS a').all()).results, [{ a: 1 }]);
  assert.equal(requests.length, 3);
  assert.equal(db.stats.retries, 2);

  requests = []; n = 0;
  await assert.rejects(db.prepare('UPDATE kv SET json = ?').bind('x').run(), /D1_HTTP_ERROR: 503/);
  assert.equal(requests.length, 1);
});

test('rate limits (429) are retried for writes too, honouring Retry-After', async () => {
  let n = 0;
  reply = () => (++n === 1 ? { ...fail(429, 971, 'Please wait and consider throttling your request speed'), headers: { 'Retry-After': '0' } } : ok([{ results: [], success: true, meta: meta() }]));
  await make().prepare('UPDATE kv SET json = ?').bind('x').run();
  assert.equal(requests.length, 2);
});

test('a request with no answer times out', async () => {
  reply = () => 'hang';
  await assert.rejects(make({ timeoutMs: 150, retries: 0 }).prepare('SELECT 1').all(), /D1_HTTP_ERROR: no answer within 150 ms/);
});

test('read-only: writes are logged and answered locally, reads still go out', async () => {
  const lines = [];
  reply = (r) => ok((r.body.batch || [r.body]).map(() => ({ results: [{ v: 1 }], success: true, meta: meta() })));
  const db = make({ readOnly: true, log: (l) => lines.push(l) });
  const w = await db.prepare("INSERT INTO kv (key, json, updated_at) VALUES (?, ?, ?)").bind('cache:weather', JSON.stringify({ value: null, error: '429 Too Many Requests' }), 't').run();
  assert.equal(w.success, true);
  assert.equal(w.meta.changes, 0);
  assert.equal(requests.length, 0);
  assert.match(lines[0], /^\[read-only\] skipped: INSERT INTO kv .* p1=cache:weather error="429 Too Many Requests"$/);

  const out = await db.batch([db.prepare('DELETE FROM agent_events WHERE ts < ?').bind('t'), db.prepare('SELECT 1 AS v'), db.prepare('UPDATE tasks SET done = 1')]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { batch: [{ sql: 'SELECT 1 AS v' }] });
  assert.deepEqual(out.map((r) => r.results), [[], [{ v: 1 }], []]);

  assert.deepEqual(await db.exec('DELETE FROM kv; DELETE FROM tasks'), { count: 2, duration: 0 });
  assert.equal(requests.length, 1);
  assert.deepEqual(await db.prepare('INSERT INTO t VALUES (1)').raw(), []);
  assert.deepEqual({ ...db.stats }, { statements: 1, reads: 1, writes: 0, skippedWrites: 6, requests: 1, retries: 0 });
  db.resetStats();
  assert.equal(db.stats.skippedWrites, 0);
});

test('isReadOnly() and splitStatements()', () => {
  for (const s of ['SELECT 1', '  select * from kv', '(SELECT 1) UNION SELECT 2', 'WITH a AS (SELECT 1) SELECT * FROM a', 'PRAGMA table_info(kv)', 'EXPLAIN QUERY PLAN SELECT 1',
    "SELECT 'x; DELETE FROM kv' AS s", '-- note\nSELECT 1', '/* DELETE */ SELECT 1', "SELECT * FROM kv WHERE key LIKE 'cache:%'", 'VALUES (1)', 'SELECT 1; SELECT 2']) assert.equal(isReadOnly(s), true, s);
  for (const s of ['INSERT INTO kv VALUES (1)', 'update tasks set done = 1', 'DELETE FROM kv', 'REPLACE INTO kv VALUES (1)', 'CREATE TABLE a (x)', 'DROP TABLE a', 'PRAGMA foreign_keys = ON',
    'WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a', 'SELECT 1; DELETE FROM kv', 'ALTER TABLE a ADD b', 'VACUUM']) assert.equal(isReadOnly(s), false, s);
  assert.deepEqual(splitStatements("SELECT ';'; -- c;\nSELECT \"a;b\" /* ; */;  ;"), ["SELECT ';'", 'SELECT "a;b"']);
  assert.deepEqual(splitStatements("INSERT INTO t VALUES ('it''s; ok')"), ["INSERT INTO t VALUES ('it''s; ok')"]);
});

test('withSession() keeps working on the same database', async () => {
  const s = make().withSession('first-unconstrained');
  await s.prepare('SELECT 1').all();
  assert.equal(s.getBookmark(), null);
  assert.equal(requests.length, 1);
});

test('concurrency is capped', async () => {
  let open = 0, peak = 0;
  const slowFetch = async (...a) => { open++; peak = Math.max(peak, open); await new Promise((r) => setTimeout(r, 20)); try { return await fetch(...a); } finally { open--; } };
  const db = make({ fetch: slowFetch, maxConcurrency: 3 });
  await Promise.all(Array.from({ length: 10 }, () => db.prepare('SELECT 1').all()));
  assert.equal(peak, 3);
  assert.equal(requests.length, 10);
});
