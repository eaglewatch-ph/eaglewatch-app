// Daily sweep of renewal scans nothing references (01:10 PHT). The guard's dialog uploads a scan BEFORE the
// submission row exists, and PR C2 keeps the scan whenever the insert's outcome is uncertain, so a dropped
// response can leave one behind. get_orphan_renewal_scans enforces the 48h floor and checks both tables
// that can hold a renewal path; this route only deletes what it returns, through the Storage API.
//
// 24h / 48h INVARIANT: this sweep deletes only scans OLDER than 48h (the 48h floor in get_orphan_renewal_scans),
// and performRenewalSubmit accepts only scans YOUNGER than 24h (renewal_scan_is_fresh). The two sets are
// disjoint and a scan's age only grows, so a late submit can never reference a scan this run has selected.
// Do not lower the floor below 24h or raise the submit window above it without redoing that argument.
//
// Bearer auth, admin-client guard, heartbeat and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { renewalScanSweep } from '@/lib/cron-health/registry'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const BUCKET = 'employee-documents'
const BATCH = 100

export const GET = withCronHealth(renewalScanSweep, async (sb) => {
  const { data, error } = await sb.rpc('get_orphan_renewal_scans', { older_than_hours: 48, limit_n: 500 })
  if (error) throw new Error(`rpc: ${error.message}`)
  // Defence in depth: this is the only place a renewal scan is deleted, so never hand Storage a name that is
  // not under renewals/ even if the SQL function were ever changed to return one.
  const names = ((data ?? []) as Array<{ name: string }>).map((r) => r.name)
  const paths = names.filter((n) => n.startsWith('renewals/'))
  // Names the guard refused. Counted so a SQL function that starts returning other paths is visible in the run
  // payload instead of being dropped without a trace.
  const dropped = names.length - paths.length
  let deleted = 0
  const failures: string[] = []
  for (let i = 0; i < paths.length; i += BATCH) {
    const { data: removed, error: rmErr } = await sb.storage.from(BUCKET).remove(paths.slice(i, i + BATCH))
    if (rmErr) { failures.push(`batch ${i / BATCH + 1}: ${rmErr.message}`); continue }
    deleted += removed?.length ?? 0
  }
  const { error: logErr } = await sb.from('storage_cleanup_log')
    .insert({ folder: 'employee-documents/renewals', deleted_count: deleted, deleted_bytes: null })
  const result = { candidates: paths.length, deleted, dropped, failures }
  if (failures.length > 0 || logErr) {
    // The first failure's own text goes into the detail: the cron-health page shows this string, not the payload.
    const parts = [failures.length ? `${failures.length} batch(es) failed to delete and will retry next run (first: ${failures[0]})` : null, logErr ? 'cleanup log write failed' : null]
    return { ...result, degraded: true, degraded_detail: parts.filter(Boolean).join('; ') }
  }
  return result
})
