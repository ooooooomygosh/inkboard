// When a cached source is due again. The jobs that refresh sources run on a fixed period (the 5-minute
// cron, the reader's 30-second poll), and a fetch is stamped when it finishes, a moment after its run
// started. Compared exactly, a 5-minute TTL is still a second or two short at the next run, and the
// refresh slips to every other run (5-minute sources every 10 minutes, 15-minute ones every 20).
// So a source counts as due slightly early: 10% of its TTL, at most 30 seconds.
export const ttlSlackMs = (ttlSec: number) => Math.min(30_000, ttlSec * 100);

/** True when the entry should be fetched again. The newer of the last success and the last error counts. */
export function cacheDue(entry: { fetchedAt: string | null; errorAt?: string }, ttlSec: number, now = Date.now()) {
  const last = entry.errorAt && (!entry.fetchedAt || entry.errorAt > entry.fetchedAt) ? entry.errorAt : entry.fetchedAt;
  if (!last) return true;
  // written as !(age < limit) so an unreadable timestamp counts as due, as before
  return !(now - Date.parse(last) < ttlSec * 1000 - ttlSlackMs(ttlSec));
}
