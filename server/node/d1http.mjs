// A D1Database for Node that talks to Cloudflare's D1 HTTP API, so the Worker's own code can run on
// another machine against the same database. It covers what the Worker uses (prepare, bind, first, all,
// run, raw, batch, exec) with the result shapes of the Workers binding.
//
// Values are sent the way the binding sends them: numbers as JSON numbers (D1 binds them as REAL, the
// binding does the same), booleans as 1/0, NaN/Infinity as NULL, ArrayBuffer and typed arrays as byte
// arrays (BLOB). undefined, objects and bigints are rejected at bind time with the binding's message.
//
// batch() goes out as one request ({"batch": [...]}) and D1 runs it as one unit: when any statement
// fails the request fails and no results come back. The Workers binding documents batch() as a
// transaction; the HTTP API documents the batch body but says nothing about rollback.
//
// readOnly: write statements are not sent. They are logged and answered with an empty success result,
// so a dry run goes through the whole job without changing the database.

const API = 'https://api.cloudflare.com/client/v4';

/** Statements that cannot change the database. Anything else counts as a write. */
export function isReadOnly(sql) {
  const stmts = splitStatements(sql);
  if (!stmts.length) return true;
  return stmts.every((s) => {
    const bare = stripLiterals(s).trim();
    const head = (/^[(\s]*([A-Za-z]+)/.exec(bare)?.[1] || '').toUpperCase();
    if (head === 'SELECT' || head === 'VALUES' || head === 'EXPLAIN') return true;
    if (head === 'WITH') return !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(bare);
    if (head === 'PRAGMA') return !bare.includes('=');
    return false;
  });
}

/** Split on semicolons outside quotes and comments; comments are removed. */
export function splitStatements(sql) {
  const out = [];
  let cur = '';
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') { const j = sql.indexOf('\n', i); i = j < 0 ? sql.length : j; cur += ' '; continue; }
    if (c === '/' && sql[i + 1] === '*') { const j = sql.indexOf('*/', i + 2); i = j < 0 ? sql.length : j + 1; cur += ' '; continue; }
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (sql[j] === close) { if (close !== ']' && sql[j + 1] === close) { j++; continue; } break; }
      }
      cur += sql.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const stripLiterals = (s) => s.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, "''");

const typeError = (v) => new Error(`D1_TYPE_ERROR: Type '${typeof v}' not supported for value '${String(v)}'`);

/** One bound value, converted like the Workers binding converts it before it reaches D1. */
export function toParam(v) {
  if (v === null) return null;
  switch (typeof v) {
    case 'string': return v;
    case 'number': return Number.isFinite(v) ? v : null;
    case 'boolean': return v ? 1 : 0;
    case 'object':
      if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
      if (ArrayBuffer.isView(v)) return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      if (Array.isArray(v)) return v.map((x) => Number(x) & 255);
      throw typeError(v);
    default: throw typeError(v);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{ accountId: string, databaseId: string, apiToken: string, readOnly?: boolean, baseUrl?: string,
 *   timeoutMs?: number, maxConcurrency?: number, retries?: number, fetch?: typeof fetch, log?: (line: string) => void }} opts
 */
export function createD1Http(opts) {
  const { accountId, databaseId, apiToken } = opts;
  if (!accountId || !databaseId || !apiToken) throw new Error('createD1Http: accountId, databaseId and apiToken are required');
  const base = `${(opts.baseUrl || API).replace(/\/+$/, '')}/accounts/${accountId}/d1/database/${databaseId}`;
  const doFetch = opts.fetch || globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const retries = opts.retries ?? 2;
  const readOnly = !!opts.readOnly;
  const log = opts.log || ((l) => console.log(l));
  const stats = { statements: 0, reads: 0, writes: 0, skippedWrites: 0, requests: 0, retries: 0 };

  // a small gate so a Promise.all over many queries does not open dozens of connections at once
  const maxConcurrency = opts.maxConcurrency ?? 6;
  let active = 0;
  const waiting = [];
  async function gate(fn) {
    if (active >= maxConcurrency) await new Promise((r) => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; waiting.shift()?.(); }
  }

  /** POST one request; retries rate limits always, and server/network errors only when nothing in it writes. */
  async function post(endpoint, body, writes) {
    for (let attempt = 0; ; attempt++) {
      let res, json, netErr;
      try {
        stats.requests++;
        res = await gate(() => doFetch(`${base}/${endpoint}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        }));
        json = await res.json().catch(() => null);
      } catch (e) { netErr = e; }
      const ok = !netErr && res.ok && json?.success === true;
      if (ok) return json.result || [];
      const status = netErr ? 0 : res.status;
      const canRetry = attempt < retries && (status === 429 || (!writes && (status === 0 || status >= 500)));
      if (canRetry) {
        stats.retries++;
        const after = Number(res?.headers?.get('retry-after'));
        await sleep(after > 0 ? Math.min(after, 10) * 1000 : 400 * 2 ** attempt + Math.random() * 200);
        continue;
      }
      if (netErr) {
        const why = netErr.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : String(netErr.cause?.message || netErr.message || netErr);
        throw new Error(`D1_HTTP_ERROR: ${why}`, { cause: netErr });
      }
      const first = json?.errors?.[0];
      const msg = first?.message || `HTTP ${status}`;
      // 7500 = the database rejected the SQL; the binding reports those as D1_ERROR
      const err = new Error(first?.code === 7500 ? `D1_ERROR: ${msg}` : `D1_HTTP_ERROR: ${status} ${msg}`);
      err.status = status; err.code = first?.code;
      throw err;
    }
  }

  function describe(st) {
    const sql = st.sql.replace(/\s+/g, ' ').trim();
    const p = st.params || [];
    let extra = '';
    if (typeof p[0] === 'string' && p[0].length <= 80 && !/\s/.test(p[0])) extra += ` p1=${p[0]}`;
    for (const v of p) {
      if (typeof v !== 'string' || !v.startsWith('{')) continue;
      try { const e = JSON.parse(v)?.error; if (typeof e === 'string') extra += ` error="${e.slice(0, 120)}"`; } catch { /* not JSON */ }
    }
    return `${sql.length > 140 ? sql.slice(0, 139) + '…' : sql}${extra}`;
  }

  const skipped = (raw) => ({
    success: true,
    meta: { duration: 0, changes: 0, last_row_id: 0, changed_db: false, size_after: 0, rows_read: 0, rows_written: 0, skipped_read_only: true },
    results: raw ? { columns: [], rows: [] } : [],
  });

  /** Run statements in one request; in read-only mode the writes are answered locally. */
  async function execute(endpoint, stmts) {
    const kinds = stmts.map((s) => (isReadOnly(s.sql) ? 'read' : 'write'));
    let send = stmts.map((s, i) => ({ s, i }));
    const out = new Array(stmts.length);
    if (readOnly) {
      send = send.filter(({ s, i }) => {
        if (kinds[i] === 'read') return true;
        stats.skippedWrites++;
        log(`[read-only] skipped: ${describe(s)}`);
        out[i] = skipped(endpoint === 'raw');
        return false;
      });
      if (!send.length) return out;
    }
    const body = send.length === 1 && stmts.length === 1
      ? { sql: send[0].s.sql, ...(send[0].s.params.length ? { params: send[0].s.params } : {}) }
      : { batch: send.map(({ s }) => ({ sql: s.sql, ...(s.params.length ? { params: s.params } : {}) })) };
    const writes = send.some(({ i }) => kinds[i] === 'write');
    const results = await post(endpoint, body, writes);
    if (results.length !== send.length || results.some((r) => r && r.success === false)) {
      throw new Error(`D1_ERROR: expected ${send.length} results, got ${results.length}${results.some((r) => r && r.success === false) ? ' (one failed)' : ''}`);
    }
    send.forEach(({ i }, k) => {
      stats.statements++;
      stats[kinds[i] === 'read' ? 'reads' : 'writes']++;
      out[i] = results[k];
    });
    return out;
  }

  const asResult = (r) => ({ success: true, meta: r.meta || {}, results: Array.isArray(r.results) ? r.results : [] });

  class Statement {
    constructor(sql, params = []) { this.sql = sql; this.params = params; }
    bind(...values) { return new Statement(this.sql, values.map(toParam)); }
    async all() { return asResult((await execute('query', [this]))[0]); }
    async run() { return this.all(); }
    async first(column) {
      const row = (await this.all()).results[0];
      if (column === undefined) return row ?? null;
      if (!row) return null;
      if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
      return row[column];
    }
    async raw(options = {}) {
      const r = (await execute('raw', [this]))[0];
      const { columns = [], rows = [] } = r.results || {};
      return options.columnNames ? [columns, ...rows] : rows;
    }
  }

  const db = {
    prepare: (sql) => new Statement(sql),
    async batch(statements) {
      if (!statements?.length) throw new Error('D1_ERROR: No SQL statements detected.');
      return (await execute('query', statements)).map(asResult);
    },
    async exec(sql) {
      const n = splitStatements(sql).length;
      if (!n) throw new Error('D1_EXEC_ERROR: No SQL statements detected.');
      if (readOnly && !isReadOnly(sql)) {
        stats.skippedWrites += n;
        log(`[read-only] skipped exec: ${describe({ sql, params: [] })}`);
        return { count: n, duration: 0 };
      }
      const writes = !isReadOnly(sql);
      let results;
      try { results = await post('query', { sql }, writes); }
      catch (e) { throw new Error(String(e.message).replace(/^D1_(HTTP_)?ERROR/, 'D1_EXEC_ERROR'), { cause: e }); }
      stats.statements += results.length;
      stats[writes ? 'writes' : 'reads'] += results.length;
      return { count: results.length, duration: results.reduce((a, r) => a + (r.meta?.duration || 0), 0) };
    },
    withSession() { return { prepare: db.prepare, batch: db.batch, getBookmark: () => null }; },
    async dump() { throw new Error('D1_ERROR: dump() is not available over the D1 HTTP API'); },
    stats,
    resetStats() { for (const k of Object.keys(stats)) stats[k] = 0; },
    readOnly,
  };
  return db;
}
