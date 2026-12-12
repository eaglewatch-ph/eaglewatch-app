// app/api/cron/doc201-backlog-digest/route.ts
// Weekly Vercel-Cron worker: sends each detachment's supervisors the 201
// documents that are ALREADY expired at their site. Runs Monday 08:15 PHT
// (00:15 UTC Monday), at the start of the chase week.
//
// This is the standing backlog, not new crossings. The daily
// expiring-documents-sweep fires each document's "expired" tier once ever and
// then goes quiet forever, which left 6,011 of 6,012 expired documents unable
// to nudge anyone (2026-08-18 adoption audit). This restates the position
// every Monday and keeps no ledger.
//
// The same run ALSO sends HR/admins one notice with the count of licence
// changes made without the 201 screens last week (only when above zero; see
// runOffScreenDigestWithDeps). It is a separate step: its failure never stops
// the supervisor digests, and it shows here as `license_offscreen` and as
// "degraded" so a silent HR notice is visible in cron health.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { doc201BacklogDigest } from '@/lib/cron-health/registry'
import { runDoc201BacklogDigest } from '@/lib/doc201/backlog-digest-sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(doc201BacklogDigest, async () => {
  const result = await runDoc201BacklogDigest()
  // 'disabled' (the registry kind is off) is a deliberate state: it is reported as such, neither degraded nor "sent". 'in_progress'
  // (another run holds a fresh claim and is mid-send) is not a failure either; an abandoned claim is reclaimed by a later run.
  const offFailed = result.license_offscreen?.status === 'read_failed' || result.license_offscreen?.status === 'send_failed'
  // The notice went out but its claim could not be stamped delivered: a re-run after the claim window could send it again.
  const offUnmarked = result.license_offscreen?.status === 'sent' && result.license_offscreen.deliveredMarkFailed === true
  const problems = [
    ...(result.errors > 0 ? [`${result.errors} detachment(s) failed to notify`] : []),
    ...(offFailed ? ['licence change notice for HR did not go out'] : []),
    ...(offUnmarked ? ['licence change notice for HR went out but was not marked delivered (a re-run after 15 minutes could send it again)'] : []),
  ]
  return {
    ...result,
    // No `skipped` — the sweep reads the whole expired population every run,
    // so a week where nothing sends is still real work. Per-detachment
    // failures don't fail the run (every other site got its digest) but must
    // not read as a clean week either.
    ...(problems.length > 0 ? {
      degraded: true,
      degraded_detail: problems.join('; '),
    } : {}),
  }
})
