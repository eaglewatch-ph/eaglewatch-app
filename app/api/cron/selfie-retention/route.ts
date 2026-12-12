// Daily sound-off selfie retention (3 years). Invoked by Vercel cron (see vercel.json), 01:30 PHT.
//
// A selfie whose photo is over 3 years old is removed from storage; the sound-off record, its times and GPS stay, photo_url stays, and the row
// is stamped photo_lost_at + photo_lost_reason 'retention' (the app then shows "Photo removed after 3 years"). Only after a durable claim under
// the storage retirement protocol (migrations 20261019121900 / 20261019122200): recovery sweep → candidates (read-only pre-filter, capped by
// app_settings) → claim (≤100 names per call, a thumbnail with its original) → remove → finish → mark → storage_cleanup_log.
//
// STRICT KILL SWITCH (owner decision): the cron removes nothing unless the notification_registry row ('admin', 'storage.selfie_retention') exists
// AND its `enabled` is exactly true. The row is seeded false; the owner flips it only after reading selfie_retention_preview().
// While OFF it still runs two repair steps that cannot delete: (1) storage_retire_stale_claims, then storage_retire_finish for those names with EVERY
// p_removed false (the database moves a claim to 'removed' only when its object is already gone from storage.objects; one whose object still exists
// stays 'claimed'), then (2) the idempotent selfie_retention_mark(null), which stamps photo_lost_at / 'retention' on sound-off rows whose photo an
// earlier run already removed (a run that removed it but failed to finish or stamp, then was switched off). "Off = no deletion" stays exact: no
// storage.remove, no storage_retire_claim, no candidates read; the ONLY storage_retire_* calls are stale_claims + an all-false finish.
//
// Bearer auth (constant-time via assertCronAuth), admin-client guard, heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { selfieRetention } from '@/lib/cron-health/registry'
import { CLAIM_SLOW_MS, CLAIM_TIMEOUT_MS } from '@/lib/storage/retire-orphans'
import {
  SELFIE_RETENTION_KIND, SELFIE_RETENTION_CAP_KEY, isRetentionEnabled, markCount, parseBatchCap, repairStaleClaimsDeletionFree, runSelfieRetention,
} from '@/lib/storage/retire-selfies'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(selfieRetention, async (sb) => {
  // Kill switch, pattern of awol-batch-reminder: a disabled / missing / null row is a healthy skip (no deletion: only the repair + label steps below).
  const { data: reg, error: regErr } = await sb
    .from('notification_registry')
    .select('enabled')
    .eq('source', 'admin')
    .eq('key', SELFIE_RETENTION_KIND)
    .maybeSingle()
  if (regErr) throw new Error('selfie retention switch could not be read')
  if (!isRetentionEnabled(reg)) {
    // Deletion-free repair, then the labels (see the header): settle claims whose object an earlier run already removed, then stamp the rows.
    // A failure in either step fails the run so it shows up; neither can delete.
    // If the settle throws after it moved some claims, those rows are 'removed' under an earlier run's id and unstamped: stamp them best effort
    // before rethrowing the ORIGINAL error (the run stays failed).
    const tally = { repaired: 0 }
    let settled: Awaited<ReturnType<typeof repairStaleClaimsDeletionFree>>
    try {
      settled = await repairStaleClaimsDeletionFree(sb, tally)
    } catch (e) {
      if (tally.repaired > 0) {
        try {
          await sb.rpc('selfie_retention_mark', { p_run_id: null })
        } catch {
          // best effort only
        }
      }
      throw e
    }
    const { data: marked, error: markErr } = await sb.rpc('selfie_retention_mark', { p_run_id: null })
    if (markErr) throw new Error(`selfie retention label step failed: ${markErr.message}`)
    return {
      skipped: true,
      reason: 'registry_disabled',
      recovered: settled.repaired,
      stale_pending: settled.pending,
      marked: markCount(marked),
      // Claims whose photo still exists need an ON run; surface them on the Cron Health page (skipped stays true).
      ...(settled.pending > 0
        ? { degraded: true, degraded_detail: `${settled.pending} retention claim(s) still hold a photo that was claimed but never removed; they are retried when retention is on` }
        : {}),
    }
  }

  const { data: cfg } = await sb.from('app_settings').select('value').eq('key', SELFIE_RETENTION_CAP_KEY).maybeSingle()
  const cap = parseBatchCap(cfg?.value)

  const r = await runSelfieRetention(sb, { cap })
  if (r.aborted) {
    // Strict failure-rate stop: the cron records `failed` (the claims stay and the next run's recovery sweep retries them).
    throw new Error(`selfie retention aborted: ${r.failures.length} failure(s), first: ${r.failures[0] ?? 'unknown'}`)
  }
  const degradedParts: string[] = []
  if (r.failures.length > 0) degradedParts.push(`${r.failures.length} failure(s): ${r.failures.slice(0, 3).join('; ')}`)
  if (r.truncated) degradedParts.push('stopped at the time budget; the rest runs next night')
  // #1856: a claim holds its lock slots for its whole scan; a slow one is the early warning before the database's own timeout cancels it.
  if (r.maxClaimMs > CLAIM_SLOW_MS) degradedParts.push(`slowest claim batch took ${r.maxClaimMs} ms (limit ${CLAIM_TIMEOUT_MS} ms)`)
  return {
    cap,
    candidates: r.candidates,
    claimed: r.claimed,
    skipped: r.skipped,
    deleted: r.deleted,
    bytes: r.bytes,
    recovered: r.recovered,
    marked: r.marked,
    max_claim_ms: r.maxClaimMs,
    failures: r.failures,
    ...(degradedParts.length > 0 ? { degraded: true, degraded_detail: degradedParts.join(' | ') } : {}),
  }
})
