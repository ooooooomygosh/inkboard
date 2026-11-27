// node --test node/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRunner, slotOf } from './runner.mjs';

const quiet = { log: () => {} };
const fakeDb = () => ({ stats: { statements: 0, reads: 0, writes: 0, skippedWrites: 0, requests: 0, retries: 0 }, resetStats() { this.stats.statements = 0; }, readOnly: false });

test('slotOf() aligns to wall-clock boundaries', () => {
  const t = Date.parse('2026-01-01T17:04:59.999Z');
  assert.equal(new Date(slotOf(t, 5 * 60_000)).toISOString(), '2026-01-01T17:00:00.000Z');
  assert.equal(new Date(slotOf(Date.parse('2026-01-01T17:05:00.000Z'), 5 * 60_000)).toISOString(), '2026-01-01T17:05:00.000Z');
});

test('the handler gets a ScheduledController-like object and the env', async () => {
  let seen;
  const env = { DB: {} };
  const r = createRunner({ ...quiet, env, worker: { scheduled: (c, e, ctx) => { seen = { c, e, ctx }; } } });
  await r.runSlot(Date.parse('2026-01-01T17:00:00Z'));
  assert.equal(seen.c.scheduledTime, Date.parse('2026-01-01T17:00:00Z'));
  assert.equal(new Date(seen.c.scheduledTime).getUTCHours(), 17);
  assert.equal(seen.c.cron, '*/5 * * * *');
  assert.equal(typeof seen.c.noRetry, 'function');
  assert.equal(seen.e, env);
  assert.equal(typeof seen.ctx.waitUntil, 'function');
});

test('waitUntil work, including work it queues itself, is part of the run', async () => {
  const order = [];
  const worker = {
    scheduled(c, e, ctx) {
      ctx.waitUntil(new Promise((res) => setTimeout(() => {
        order.push('a');
        ctx.waitUntil(new Promise((r2) => setTimeout(() => { order.push('b'); r2(); }, 20)));
        res();
      }, 20)));
      order.push('handler');
    },
  };
  const res = await createRunner({ ...quiet, worker, env: {} }).runSlot(0);
  assert.deepEqual(order, ['handler', 'a', 'b']);
  assert.equal(res.ok, true);
});

test('errors from the handler or from waitUntil fail the run and are reported', async () => {
  const lines = [];
  const worker = { scheduled(c, e, ctx) { ctx.waitUntil(Promise.reject(new Error('D1_ERROR: boom'))); } };
  const res = await createRunner({ log: (l) => lines.push(l), worker, env: {}, db: fakeDb() }).runSlot(Date.parse('2026-01-01T00:05:00Z'));
  assert.equal(res.ok, false);
  assert.match(res.error, /boom/);
  assert.match(lines[0], /^run FAILED slot=2026-01-01T00:05:00.000Z took=\d+\.\ds d1=0 queries \(0 read, 0 write\) in 0 requests error=D1_ERROR: boom$/);
});

test('a run longer than the timeout is reported and onTimeout is called', async () => {
  let called = 0;
  const worker = { scheduled(c, e, ctx) { ctx.waitUntil(new Promise((r) => setTimeout(r, 300))); } };
  const res = await createRunner({ ...quiet, worker, env: {}, timeoutSec: 0.05, onTimeout: () => { called++; } }).runSlot(0);
  assert.equal(res.timedOut, true);
  assert.equal(res.ok, false);
  assert.equal(called, 1);
});

test('runs never overlap: a slot during a run is skipped', async () => {
  let release;
  const worker = { scheduled: () => new Promise((r) => { release = r; }) };
  const lines = [];
  const r = createRunner({ log: (l) => lines.push(l), worker, env: {} });
  const first = r.tick(0);
  assert.equal(r.busy, true);
  assert.equal(await r.tick(300_000), null);
  assert.match(lines[0], /run skipped slot=1970-01-01T00:05:00.000Z/);
  release();
  await first;
  assert.equal(r.busy, false);
  assert.equal(r.health.skipped, 1);
  assert.equal(r.health.runs, 1);
});

test('the schedule fires on the next boundary with that boundary as scheduledTime', async () => {
  // a fake clock 40 ms before 00:05:00
  let offset = Date.parse('2026-01-01T00:04:59.960Z') - Date.now();
  const now = () => Date.now() + offset;
  const slots = [];
  const r = createRunner({ ...quiet, now, env: {}, worker: { scheduled: (c) => { slots.push(c.scheduledTime); } } });
  r.start();
  assert.equal(r.health.nextRunAt, '2026-01-01T00:05:00.000Z');
  await new Promise((res) => setTimeout(res, 150));
  await r.stop();
  assert.deepEqual(slots.map((s) => new Date(s).toISOString()), ['2026-01-01T00:05:00.000Z']);
  assert.equal(r.health.nextRunAt, '2026-01-01T00:10:00.000Z');
  offset = 0;
});

test('the health file records the last run', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ib-cron-')), 'health.json');
  const db = fakeDb();
  const r = createRunner({ ...quiet, env: {}, db, healthFile: file, worker: { scheduled: () => { db.stats.statements = 7; } } });
  await r.runSlot(Date.parse('2026-01-01T00:10:00Z'));
  const h = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(h.runs, 1);
  assert.equal(h.lastRun.ok, true);
  assert.equal(h.lastRun.slot, '2026-01-01T00:10:00.000Z');
  assert.equal(h.lastRun.d1.statements, 7);
  assert.ok(h.lastOkAt);
});
