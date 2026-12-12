// The selfie retention cron's client of the storage RETIREMENT PROTOCOL (migrations 20261019121900 + 20261019122200, plan docs/superpowers/plans/
// 2026-10-19-storage-retirement-a-b-c.md, part C). A sound-off selfie is removed when the photo is over 3 years old; the record, its times and
// location stay, photo_url stays, and the row is stamped photo_lost_at + photo_lost_reason 'retention' (the app shows "Photo removed after 3 years").
//
//   recovery sweep (retention claims a crashed / failed earlier run left: claimed -> remove -> finish)  ->  mark (removed -> stamped)
//   ->  selfie_retention_candidates (read-only pre-filter, at most `cap` originals)
//   ->  storage_retire_claim purpose 'retention' (<= 100 names per call, an original and its thumbnail in the same call)
//   ->  remove the claimed names  ->  storage_retire_finish  ->  selfie_retention_mark(run)  ->  storage_cleanup_log `selfie-retention/<folder>`.
//
// The claim re-decides eligibility under the per-object lock (age of the photo itself, every referencing sound-off row, any other reference), and
// from then on every new reference to the object is refused or degraded by the database, so the candidates list is only a pre-filter: never
// remove a name the claim call did not return. A removal that fails KEEPS its claim; the next run's sweep retries it. The marking is idempotent.
// While the kill switch is off the route calls only repairStaleClaimsDeletionFree (stale_claims + finish with every p_removed false) and the mark.
//
// Claim hardening (migration 20261215100000, plan docs/superpowers/plans/2026-11-17-storage-claim-hardening.md; awaits the owner's production go):
// the pair rule now holds for BOTH purposes (a name is claimed only with both lock slots of its pair held, an original only together with any
// existing thumbnail row), storage_retire_stale_claims lists claims whose object is ABSENT first, and the sweep settles those absent claims
// (settleAbsentStaleClaims: an all-false finish) BEFORE it removes anything, so a gone-object claim can never sit behind a failing removal.
// The result carries maxClaimMs (slowest claim rpc); the switched-off repair reports how many stale claims still hold an existing photo.
import {
  CLAIM_BATCH, DEADLINE_MS, ORPHAN_BUCKET, batchGroups, overFailureRate, pairWithThumbs, removeAndFinish, settleAbsentStaleClaims,
  type OrphanRow, type Progress,
} from '@/lib/storage/retire-orphans'

/** Service-role client, untyped at the boundary like every cron (the generated Database type is stale — see CLAUDE.md). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

/** notification_registry row (source 'admin') that switches the cron on. Seeded OFF; the owner flips it after reading selfie_retention_preview(). */
export const SELFIE_RETENTION_KIND = 'storage.selfie_retention'
export const SELFIE_RETENTION_CAP_KEY = 'storage.selfie_retention.batch_cap'
export const DEFAULT_BATCH_CAP = 500
export const MIN_BATCH_CAP = 1
export const MAX_BATCH_CAP = 2000

/** The kill switch, strict like awol-batch-reminder: only an existing row whose `enabled` is exactly true runs. */
export const isRetentionEnabled = (reg: { enabled?: unknown } | null | undefined): boolean => !!reg && reg.enabled === true

/** Names per night, 1..2000; anything missing or unparseable falls back to the default, out-of-range values are clamped. */
export function parseBatchCap(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw) ? Number(raw) : NaN
  if (!Number.isFinite(n)) return DEFAULT_BATCH_CAP
  return Math.min(MAX_BATCH_CAP, Math.max(MIN_BATCH_CAP, Math.trunc(n)))
}

/** storage_cleanup_log folder: selfie-retention/<top folder> (guard-soundoffs, sa-soundoffs, deployment-soundoffs, soundoffs). */
export const retentionLogFolder = (_bucket: string, name: string) => `selfie-retention/${name.split('/')[0] ?? ''}`

export interface RetentionResult {
  candidates: number
  claimed: number
  skipped: number
  deleted: number
  bytes: number
  recovered: number
  /** sound-off rows stamped photo_lost_at / 'retention' (recovery marking + this run's marking). */
  marked: number
  failures: string[]
  aborted: boolean
  truncated: boolean
  /** Longest storage_retire_claim rpc of the run in ms (0 when no claim ran). */
  maxClaimMs: number
}

export const markCount = (data: unknown): number => {
  const n = (data as { soundoffs?: unknown } | null)?.soundoffs
  return typeof n === 'number' ? n : 0
}

/**
 * The ONLY storage_retire_* work the cron does while its kill switch is off, and it cannot delete: settleAbsentStaleClaims reads the stale
 * retention claims (same call as the ON sweep) and finishes them with every p_removed false, which the database turns into 'removed' only when
 * the object is already absent from storage.objects (an earlier ON run removed it but its finish failed). A claim whose object still exists
 * stays 'claimed' and is counted in `pending` (it needs an ON run). Never removes, claims or reads candidates. `tally.repaired` is the
 * caller's view of progress when an rpc throws midway. An rpc error throws (the run fails visibly, nothing was deleted).
 */
export async function repairStaleClaimsDeletionFree(
  sb: AdminClient,
  tally: { repaired: number } = { repaired: 0 },
): Promise<{ repaired: number; pending: number; remaining: string[] }> {
  return settleAbsentStaleClaims(sb, 'retention', ORPHAN_BUCKET, tally)
}

/**
 * One whole retention run. Throws when an rpc fails (the cron records `failed`) - after the work already done is logged;
 * returns `aborted: true` after a strict failure-rate stop.
 */
export async function runSelfieRetention(
  sb: AdminClient,
  opts: { cap?: number; now?: () => number; runId?: string } = {},
): Promise<RetentionResult> {
  const now = opts.now ?? Date.now
  const startedAt = now()
  const runId = opts.runId ?? crypto.randomUUID()
  const cap = parseBatchCap(opts.cap ?? DEFAULT_BATCH_CAP)
  const progress: Progress = { attempted: 0, failed: 0, deleted: 0, bytes: 0, failures: [], perFolder: new Map() }
  const res: RetentionResult = { candidates: 0, claimed: 0, skipped: 0, deleted: 0, bytes: 0, recovered: 0, marked: 0, failures: [], aborted: false, truncated: false, maxClaimMs: 0 }
  let aborted = false
  let fatal: Error | null = null
  let stampTried = false
  const tally = { repaired: 0 }

  try {
    // 1. Recovery sweep: retention claims an earlier run took and did not finish. Settle the ones whose object is already gone FIRST
    //    (deletion-free, #2253: recovered only, never a removal attempt), remove the rest, then mark whatever an earlier run removed but did
    //    not mark. Both are idempotent.
    const settled = await settleAbsentStaleClaims(sb, 'retention', ORPHAN_BUCKET, tally)
    res.recovered += settled.repaired
    const staleNames = settled.remaining
    for (let i = 0; i < staleNames.length && !aborted; i += CLAIM_BATCH) {
      if (now() - startedAt > DEADLINE_MS) { res.truncated = true; break }
      const before = progress.deleted
      await removeAndFinish(sb, ORPHAN_BUCKET, staleNames.slice(i, i + CLAIM_BATCH), `recovery ${i / CLAIM_BATCH + 1}`, new Map(), progress, retentionLogFolder)
      res.recovered += progress.deleted - before
      aborted = overFailureRate(progress)
    }
    //    The mark runs even when the sweep was stopped by the failure-rate abort: batches finished before the abort are 'removed' under an EARLIER
    //    run's id, nothing throws on an abort (so the catch-block stamp never runs) and step 4 only sees this run's own batches.
    const { data: m0, error: m0Err } = await sb.rpc('selfie_retention_mark', { p_run_id: null })
    if (m0Err) throw new Error(`mark rpc (recovery): ${m0Err.message}`)
    res.marked += markCount(m0)

    // 2. Read-only pre-filter, ALWAYS before a claim; the claim re-decides everything under the locks.
    if (!aborted && !res.truncated) {
      const { data: found, error: rpcErr } = await sb.rpc('selfie_retention_candidates', { p_limit: cap, p_years: 3 })
      if (rpcErr) throw new Error(`candidates rpc: ${rpcErr.message}`)
      const rows = (found ?? []) as OrphanRow[]
      res.candidates = rows.length
      const sizes = new Map<string, number>(rows.map((r) => [r.name, Number(r.size_bytes ?? 0)]))

      // 3. claim -> remove -> finish, one batch at a time (a thumbnail always in the call of its original).
      const batches = batchGroups(pairWithThumbs(rows.map((r) => r.name)))
      for (let i = 0; i < batches.length && !aborted; i++) {
        if (now() - startedAt > DEADLINE_MS) { res.truncated = true; break }
        const claimStart = now()
        const { data: claimed, error: claimErr } = await sb.rpc('storage_retire_claim', {
          p_bucket: ORPHAN_BUCKET, p_names: batches[i], p_purpose: 'retention', p_run_id: runId,
        })
        const claimMs = now() - claimStart
        if (claimErr) throw new Error(`claim rpc (batch ${i + 1}, ${claimMs} ms): ${claimErr.message}`)
        res.maxClaimMs = Math.max(res.maxClaimMs, claimMs)
        const got = ((claimed ?? []) as string[]).filter((n) => batches[i].includes(n))   // never remove a name the call did not ask about
        res.claimed += got.length
        res.skipped += batches[i].length - got.length
        if (got.length === 0) continue
        const before = progress.deleted
        await removeAndFinish(sb, ORPHAN_BUCKET, got, `batch ${i + 1}`, sizes, progress, retentionLogFolder)
        res.deleted += progress.deleted - before
        aborted = overFailureRate(progress)
      }
    }

    // 4. Stamp this run's removals (also after an abort: whatever WAS removed must not stay unmarked until tomorrow). Removals of the recovery
    //    sweep were already stamped by the unconditional mark in step 1, aborted or not.
    if (res.deleted > 0 || res.claimed > 0) {
      stampTried = true
      const { data: m1, error: m1Err } = await sb.rpc('selfie_retention_mark', { p_run_id: runId })
      if (m1Err) throw new Error(`mark rpc: ${m1Err.message}`)
      res.marked += markCount(m1)
    }
  } catch (e) {
    fatal = e instanceof Error ? e : new Error(String(e))
    // A later rpc failed (or the run threw some other way) after earlier batches were already removed and finished: stamp those removals best
    // effort before rethrowing, so those sound-off rows do not name a deleted photo unmarked until the next run's recovery marking (which the
    // owner switching the cron off after a failed run would never reach: the route also runs the deletion-free repair and the mark while off). progress.deleted also
    // counts the recovery sweep's removals, whose ledger rows carry an EARLIER run's id, so the mark is NOT scoped to this run (p_run_id null: every
    // 'removed' retention row, the same idempotent call the route makes while switched off). A failed stamp here changes nothing: the original error
    // is the one rethrown and the mark is idempotent.
    // tally.repaired: claims the settle moved to 'removed' before it threw (they are 'removed' under an earlier run's id, so only this null mark reaches them).
    if (!stampTried && (tally.repaired > 0 || progress.deleted > 0 || res.claimed > 0)) {
      try {
        const { data: m2 } = await sb.rpc('selfie_retention_mark', { p_run_id: null })
        res.marked += markCount(m2)
      } catch {
        // best effort only
      }
    }
  }

  // 5. Log what was actually removed, per folder (nothing logged for a run that removed nothing: the table is the orphan cron's ledger too).
  const logErrors: string[] = []
  for (const [folder, f] of progress.perFolder) {
    const { error } = await sb.from('storage_cleanup_log').insert({ folder, deleted_count: f.count, deleted_bytes: f.bytes })
    if (error) logErrors.push(`log ${folder}: ${error.message}`)
  }
  if (fatal) throw fatal

  res.deleted = progress.deleted
  res.bytes = progress.bytes
  res.failures = [...progress.failures, ...logErrors]
  res.aborted = aborted
  return res
}
