// Docker HEALTHCHECK: healthy while the last successful run (or the start) is less than three slots old.
import fs from 'node:fs';

const file = process.env.HEALTH_FILE || '/tmp/inkboard-cron-health.json';
const limit = 3 * (Number(process.env.CRON_INTERVAL_MIN) || 5) * 60_000 + 60_000;
try {
  const h = JSON.parse(fs.readFileSync(file, 'utf8'));
  const age = Date.now() - Date.parse(h.lastOkAt || h.startedAt);
  if (age < limit) process.exit(0);
  console.log(`no successful run for ${Math.round(age / 60_000)} min; last error: ${h.lastRun?.error || 'none'}`);
} catch (e) {
  console.log(`cannot read ${file}: ${e.message}`);
}
process.exit(1);
