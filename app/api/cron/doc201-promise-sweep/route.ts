// app/api/cron/doc201-promise-sweep/route.ts
// Daily Vercel-Cron worker (00:00 UTC = 08:00 PHT) for the 201 hard-copy promises (plan R6-3/R6-7/R8-3/R8-5):
//   1. the reminder outbox: enqueue -> claim -> deliver in-app / email (lib/doc201/promise-sweep.ts; the SQL half owns eligibility);
//   2. the scan-history sweep: finish half-done purges and stamp objects an old app build deleted (lib/doc201/scan-history-sweep.ts);
//      it also COUNTS the scans past the retention period (lib/doc201/scan-retention.ts) -- nothing is ever deleted by the sweep;
//   3. on a PHT Monday, the weekly HR digest of overdue promises (lib/doc201/overdue-digest.ts; the once-per-ISO-week claim lives in the
//      database: taken, marked delivered after the send, given back on a failure, reclaimed after the stale window when its run died).
// Bearer auth, admin-client guard, heartbeat and run-outcome recording live in withCronHealth. The two steps are independent: a failure
// in one never skips the other, and either failing fails the run (the outbox and the history are both retry-safe, so tomorrow resumes).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { doc201PromiseSweep } from '@/lib/cron-health/registry'
import { runDoc201PromiseSweep } from '@/lib/doc201/promise-sweep'
import { runScanHistorySweep } from '@/lib/doc201/scan-history-sweep'
import { countPastRetentionScans } from '@/lib/doc201/scan-retention'
import { promiseSweepHealth } from '@/lib/doc201/promise-sweep-health'
import { runOverdueDigest, DOC201_OVERDUE_DIGEST_KIND, type OverdueDigestResult } from '@/lib/doc201/overdue-digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { isNotificationEnabledStrict } from '@/lib/notifications/registry'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Up to 30 claim batches of 100 with a send each, inside a 240 s budget, then the history sweep: same ceiling as the sibling sweeps.
export const maxDuration = 300

export const GET = withCronHealth(doc201PromiseSweep, async (sb) => {
  const started = Date.now()
  let promise: Awaited<ReturnType<typeof runDoc201PromiseSweep>> | null = null
  let promiseError: unknown = null
  try {
    promise = await runDoc201PromiseSweep(sb, { deadlineMs: started + 200_000 })
  } catch (e) {
    promiseError = e
    console.error('[doc201-promise-sweep] promise step failed', { error: e })
  }
  let scan: Awaited<ReturnType<typeof runScanHistorySweep>> | null = null
  let scanError: unknown = null
  try {
    scan = await runScanHistorySweep(sb, { deadlineMs: started + 270_000 })
  } catch (e) {
    scanError = e
    console.error('[doc201-promise-sweep] scan history step failed', { error: e })
  }
  // Retention is a count only (a failed read must not fail the run: it is a report, not a duty).
  let pastRetention: number | null = null
  try {
    pastRetention = await countPastRetentionScans(sb, todayPHT())
  } catch (e) {
    console.error('[doc201-promise-sweep] retention count failed', { error: e })
  }
  let digest: OverdueDigestResult | null = null
  let digestError: unknown = null
  try {
    digest = await runOverdueDigest(sb, {
      today: todayPHT(),
      // Error-checked read that throws (the digest then fails closed: nothing claimed or sent); getNotificationMeta swallows a failed SELECT into an enabled default.
      isEnabled: () => isNotificationEnabledStrict('admin', DOC201_OVERDUE_DIGEST_KIND),
      notify: (n) => notifyAdmins(n),
    })
  } catch (e) {
    digestError = e
    console.error('[doc201-promise-sweep] overdue digest step failed', { error: e })
  }
  if (promiseError || scanError || digestError) throw (promiseError ?? scanError ?? digestError)

  // 'in_progress' (another run holds a fresh claim) and 'disabled' are not failures. A digest that went out but could not be marked delivered is
  // degraded: a manual re-run after the claim window could send it again. Every problem is listed in the detail, the time budget included.
  return {
    ...promise,
    ...scan,
    scanPastRetention: pastRetention,
    ...digest,
    ...promiseSweepHealth({ promise, scan, digest }),
  }
})
