// The Worker's scheduled job (refresh data sources, AI jobs, nightly cleanup) run by Node on your own
// server, against the same D1 database through the D1 HTTP API. The Worker keeps serving the device and
// the editor; only its cron trigger moves here. See docs/setup.md, "在自己的服务器上跑定时任务".
//
//   node inkboard-cron.mjs              every CRON_INTERVAL_MIN minutes, first run on the next boundary
//   node inkboard-cron.mjs --now        same, plus one run right away
//   node inkboard-cron.mjs --once       a single run for the current slot, then exit (0 = ok)
//   --read-only (or D1_READ_ONLY=1)     log writes instead of sending them
//   --at=2026-01-01T17:00:00Z           with --once: the slot to run as (scheduledTime)
import worker from '../src/index.ts';
import { createD1Http } from './d1http.mjs';
import { createRunner, slotOf } from './runner.mjs';

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
const die = (msg) => { console.error(msg); process.exit(2); };

process.env.TZ ||= 'UTC'; // Workers run in UTC

const missing = ['CF_ACCOUNT_ID', 'CF_API_TOKEN', 'D1_DATABASE_ID'].filter((k) => !process.env[k]);
if (missing.length) die(`missing environment variables: ${missing.join(', ')}`);
const intervalMin = Number(process.env.CRON_INTERVAL_MIN || 5);
if (!Number.isInteger(intervalMin) || intervalMin < 1 || 60 % intervalMin) die('CRON_INTERVAL_MIN must divide 60 (1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30 or 60)');
const timeoutSec = Number(process.env.RUN_TIMEOUT_SEC || 600);
if (!(timeoutSec > 0)) die('RUN_TIMEOUT_SEC must be a positive number of seconds');
const readOnly = flag('read-only') || truthy(process.env.D1_READ_ONLY);

const db = createD1Http({
  accountId: process.env.CF_ACCOUNT_ID,
  databaseId: process.env.D1_DATABASE_ID,
  apiToken: process.env.CF_API_TOKEN,
  readOnly,
  log,
});

// The Worker's other bindings. The scheduled job reads only DB; the tokens are passed through when set.
const env = {
  DB: db,
  ASSETS: { fetch: async () => new Response('static assets are served by the Worker', { status: 404 }) },
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || '',
  DEVICE_TOKEN: process.env.DEVICE_TOKEN || '',
  INGEST_TOKEN: process.env.INGEST_TOKEN || '',
};

const runner = createRunner({
  worker, env, db, intervalMin, timeoutSec, log,
  healthFile: process.env.HEALTH_FILE || '/tmp/inkboard-cron-health.json',
  // a run cannot be cancelled from outside; exiting is the only way to keep it from overlapping the next
  onTimeout: () => { log('exiting: the timed-out run must not overlap the next one'); process.exit(1); },
});

// Workers log unhandled rejections and carry on; do the same instead of crashing.
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${e?.message || e}`));

if (flag('once')) {
  const at = opt('at');
  const slot = at ? Date.parse(at) : slotOf(Date.now(), intervalMin * 60_000);
  if (!Number.isFinite(slot)) die(`--at: not a date: ${at}`);
  const r = await runner.runSlot(slot);
  process.exit(r.ok ? 0 : 1);
}

runner.start({ runNow: flag('now') || truthy(process.env.RUN_ON_START) });
log(`inkboard-cron started: ${runner.cron}${readOnly ? ', READ-ONLY' : ''}, run timeout ${timeoutSec}s, next run ${runner.health.nextRunAt}`);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, async () => {
    log(`${sig}: stopping${runner.busy ? ' after the current run' : ''}`);
    await runner.stop();
    process.exit(0);
  });
}
