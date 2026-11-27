// node --test src/ttl.test.mjs (Node 24 runs the .ts import directly)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheDue, ttlSlackMs } from './ttl.ts';

const T0 = Date.parse('2026-01-01T10:00:00Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();

test('never fetched is due', () => {
  assert.equal(cacheDue({ value: null, fetchedAt: null }, 300, T0), true);
});

test('a strict 5-minute schedule refreshes a 5-minute source on every run', () => {
  // the previous run started at 10:00:00 and its fetch finished at 10:00:02; the next run starts at 10:05:00
  assert.equal(cacheDue({ fetchedAt: at(2) }, 300, T0 + 300_000), true);
  // and a 15-minute source on every third run
  assert.equal(cacheDue({ fetchedAt: at(2) }, 900, T0 + 600_000), false);
  assert.equal(cacheDue({ fetchedAt: at(2) }, 900, T0 + 900_000), true);
});

test('well inside the TTL is not due', () => {
  assert.equal(cacheDue({ fetchedAt: at(0) }, 300, T0 + 200_000), false);
  assert.equal(cacheDue({ fetchedAt: at(0) }, 300, T0 + 269_000), false);
  assert.equal(cacheDue({ fetchedAt: at(0) }, 300, T0 + 270_000), true);
});

test('short TTLs keep most of their length: the live-market 60 s TTL behind a 30 s poll', () => {
  assert.equal(ttlSlackMs(60), 6_000);
  assert.equal(cacheDue({ fetchedAt: at(0) }, 60, T0 + 30_500), false);
  assert.equal(cacheDue({ fetchedAt: at(0) }, 60, T0 + 53_000), false);
  assert.equal(cacheDue({ fetchedAt: at(0) }, 60, T0 + 60_500), true);
});

test('the slack is at most 30 s', () => {
  assert.equal(ttlSlackMs(12 * 3600), 30_000);
  assert.equal(cacheDue({ fetchedAt: at(0) }, 12 * 3600, T0 + (12 * 3600 - 31) * 1000), false);
  assert.equal(cacheDue({ fetchedAt: at(0) }, 12 * 3600, T0 + (12 * 3600 - 29) * 1000), true);
});

test('a newer error counts as the last attempt, an older one does not', () => {
  assert.equal(cacheDue({ fetchedAt: at(0), errorAt: at(250), error: 'x' }, 300, T0 + 300_000), false);
  assert.equal(cacheDue({ fetchedAt: at(250), errorAt: at(0), error: 'x' }, 300, T0 + 300_000), false);
  assert.equal(cacheDue({ fetchedAt: at(250), errorAt: at(0), error: 'x' }, 300, T0 + 530_000), true);
  assert.equal(cacheDue({ fetchedAt: null, errorAt: at(100), error: 'x' }, 300, T0 + 150_000), false);
});

test('an unreadable timestamp counts as due', () => {
  assert.equal(cacheDue({ fetchedAt: 'garbage' }, 300, T0), true);
});
