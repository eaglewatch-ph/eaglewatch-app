// Daily orphan-storage cleanup. Invoked by Vercel cron (see vercel.json).
//
// Storage objects whose path no longer matches any photo_url / photo_urls /
// attachment column in the DB, older than 8 days, are removed via the Storage
// API (bucket `photos`, then the private `movement-documents` bucket and the `videos` bucket: further
// passes of the same protocol with their own pre-filters, get_orphan_movement_document_paths and get_orphan_video_paths) — but only after a durable claim (storage retirement protocol, migration
// 20261019121900): recovery sweep → get_orphan_storage_paths pre-filter → claim
// (≤100 names per call, a thumbnail with its original) → remove the claimed
// names → finish → log. Results are appended to public.storage_cleanup_log.
// A claimed object can never be referenced again (the database refuses it), so
// a late-arriving offline upload can no longer save a link to a deleted photo.
//
// SWITCH: notification_registry ('admin', 'storage.orphan_cleanup'). Read first; a read error fails the run and deletes nothing. Unless its
// `enabled` is exactly true the run is a DRY RUN (nothing claimed or removed): a healthy skip when the row says off, reported degraded when
// the row is missing. Either way the run prunes media access log rows older than 180 days.
//
// Bearer auth (constant-time via assertCronAuth), admin-client guard,
// heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { cleanupOrphanStorage } from '@/lib/cron-health/registry'
import {
  CLAIM_SLOW_MS, CLAIM_TIMEOUT_MS, ORPHAN_CLEANUP_KIND, dryRunOrphanRetirement, pruneMediaAccessLog, runOrphanRetirement,
} from '@/lib/storage/retire-orphans'
import { readStorageSwitch } from '@/lib/storage/storage-switch'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(cleanupOrphanStorage, async (sb) => {
  const state = await readStorageSwitch(sb, ORPHAN_CLEANUP_KIND)
  const accessLog = await pruneMediaAccessLog(sb)

  if (state !== 'on') {
    const dry = await dryRunOrphanRetirement(sb)
    const problems = [
      ...(state === 'missing' ? ['the clean-up switch row is missing, so nothing is removed'] : []),
      ...(accessLog.failure ? [accessLog.failure] : []),
    ]
    return {
      skipped: true,
      dry_run: true,
      reason: `switch_${state}`,
      ...dry,
      access_log_pruned: accessLog.pruned,
      ...(problems.length > 0 ? { degraded: true, degraded_detail: problems.join(' | ') } : {}),
    }
  }

  const r = await runOrphanRetirement(sb)
  if (r.aborted) {
    // Strict failure-rate stop: the cron records `failed` (the claims stay and the next run's recovery sweep retries them).
    throw new Error(`orphan cleanup aborted: ${r.failures.length} failure(s), first: ${r.failures[0] ?? 'unknown'}`)
  }
  const failures = accessLog.failure ? [...r.failures, accessLog.failure] : r.failures
  const degradedParts: string[] = []
  if (failures.length > 0) degradedParts.push(`${failures.length} failure(s): ${failures.slice(0, 3).join('; ')}`)
  if (r.truncated) degradedParts.push('stopped at the time budget; the rest runs next night')
  // #1856: a claim holds its lock slots for its whole scan; a slow one is the early warning before the database's own timeout cancels it.
  if (r.maxClaimMs > CLAIM_SLOW_MS) degradedParts.push(`slowest claim batch took ${r.maxClaimMs} ms (limit ${CLAIM_TIMEOUT_MS} ms)`)
  return {
    candidates: r.candidates,
    claimed: r.claimed,
    skipped: r.skipped,
    deleted: r.deleted,
    bytes: r.bytes,
    recovered: r.recovered,
    pruned: r.pruned,
    access_log_pruned: accessLog.pruned,
    max_claim_ms: r.maxClaimMs,
    failures,
    by_bucket: r.byBucket,
    ...(degradedParts.length > 0 ? { degraded: true, degraded_detail: degradedParts.join(' | ') } : {}),
  }
})
