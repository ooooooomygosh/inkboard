// Calls a Worker's scheduled() handler on a wall-clock schedule, the way a Cloudflare cron trigger does:
// every N minutes on the minute boundary, with controller.scheduledTime set to that boundary. Work passed
// to ctx.waitUntil() counts as part of the run. Runs never overlap: a slot that comes up while the
// previous run is still going is skipped and logged.
import fs from 'node:fs';

export const slotOf = (t, intervalMs) => Math.floor(t / intervalMs) * intervalMs;
const iso = (t) => new Date(t).toISOString();

/**
 * @param {{ worker: { scheduled: Function }, env: object, db?: { stats?: object, resetStats?: () => void, readOnly?: boolean },
 *   intervalMin?: number, timeoutSec?: number, healthFile?: string, log?: (line: string) => void,
 *   onTimeout?: (result: object) => void, now?: () => number }} o
 */
export function createRunner(o) {
  const { worker, env, db } = o;
  const intervalMin = o.intervalMin ?? 5;
  const intervalMs = intervalMin * 60_000;
  const timeoutSec = o.timeoutSec ?? 600;
  const log = o.log || ((l) => console.log(l));
  const now = o.now || Date.now;
  const cron = intervalMin === 60 ? '0 * * * *' : `*/${intervalMin} * * * *`;
  const health = {
    pid: process.pid, startedAt: iso(now()), intervalMin, readOnly: !!db?.readOnly,
    runs: 0, failures: 0, skipped: 0, consecutiveFailures: 0, lastOkAt: null, lastRun: null, nextRunAt: null,
  };
  let busy = null;
  let timer = null;
  let stopped = false;

  function writeHealth() {
    if (!o.healthFile) return;
    try {
      fs.writeFileSync(o.healthFile + '.tmp', JSON.stringify(health, null, 2) + '\n');
      fs.renameSync(o.healthFile + '.tmp', o.healthFile);
    } catch (e) { log(`health file not written: ${e.message}`); }
  }

  /** One run for the given slot (ms since epoch). Resolves when the handler and all waitUntil work finish, or at the timeout. */
  async function runSlot(slot) {
    const pending = [];
    const ctx = { waitUntil: (p) => { pending.push(Promise.resolve(p)); }, passThroughOnException() {}, props: {} };
    const controller = { scheduledTime: slot, cron, noRetry() {} };
    const errors = [];
    db?.resetStats?.();
    const startedAt = now();
    const t0 = performance.now();
    const work = (async () => {
      try { await worker.scheduled(controller, env, ctx); } catch (e) { errors.push(e); }
      // waitUntil work may queue more waitUntil work while it runs
      for (let done = 0; done < pending.length;) {
        const batch = pending.slice(done);
        done = pending.length;
        for (const r of await Promise.allSettled(batch)) if (r.status === 'rejected') errors.push(r.reason);
      }
    })();
    busy = work.finally(() => { busy = null; });
    let timedOut = false;
    let tm;
    await Promise.race([work, new Promise((r) => { tm = setTimeout(() => { timedOut = true; r(); }, timeoutSec * 1000); })]);
    clearTimeout(tm);

    const durationMs = Math.round(performance.now() - t0);
    const d1 = { ...(db?.stats || {}) };
    const ok = !timedOut && !errors.length;
    const error = timedOut ? `timed out after ${timeoutSec}s` : errors.length ? errors.map((e) => String(e?.message || e)).join('; ').slice(0, 500) : null;
    health.runs++;
    health.lastRun = { slot: iso(slot), startedAt: iso(startedAt), finishedAt: iso(now()), durationMs, ok, error, d1 };
    if (ok) { health.lastOkAt = health.lastRun.finishedAt; health.consecutiveFailures = 0; }
    else { health.failures++; health.consecutiveFailures++; }
    writeHealth();

    const q = d1.statements === undefined ? '' : ` d1=${d1.statements} queries (${d1.reads} read, ${d1.writes} write${d1.skippedWrites ? `, ${d1.skippedWrites} writes skipped` : ''}) in ${d1.requests} requests${d1.retries ? `, ${d1.retries} retries` : ''}`;
    log(`run ${ok ? 'ok' : 'FAILED'} slot=${iso(slot)} took=${(durationMs / 1000).toFixed(1)}s${q}${error ? ` error=${error}` : ''}`);
    const result = { ok, timedOut, durationMs, d1, error };
    if (timedOut) o.onTimeout?.(result);
    return result;
  }

  async function tick(slot) {
    if (busy) {
      health.skipped++;
      writeHealth();
      log(`run skipped slot=${iso(slot)}: the previous run is still going`);
      return null;
    }
    return runSlot(slot);
  }

  function scheduleNext() {
    if (stopped) return;
    const slot = slotOf(now(), intervalMs) + intervalMs;
    health.nextRunAt = iso(slot);
    writeHealth();
    const fire = () => {
      const wait = slot - now();
      if (wait > 0) { timer = setTimeout(fire, wait); return; }
      scheduleNext();
      tick(slot);
    };
    timer = setTimeout(fire, slot - now());
  }

  return {
    runSlot,
    tick,
    /** Start the schedule. The first run waits for the next boundary unless runNow is set. */
    start({ runNow = false } = {}) {
      if (runNow) tick(slotOf(now(), intervalMs));
      scheduleNext();
    },
    /** Stop scheduling; resolves once a run in progress has finished. */
    async stop() { stopped = true; clearTimeout(timer); if (busy) await busy; },
    get busy() { return !!busy; },
    health,
    cron,
  };
}
