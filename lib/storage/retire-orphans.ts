// The orphan cleanup's client of the storage RETIREMENT PROTOCOL (migration 20261019121900, plan docs/superpowers/plans/
// 2026-10-19-storage-retirement-a-b-c.md, part R). An object is removed only through a durable claim:
//
//   recovery sweep (claims a crashed / failed earlier run left: settle the absent ones, then remove the rest)  ->  get_orphan_storage_paths
//   (read-only pre-filter)  ->  storage_retire_claim (<= 100 names per call, a thumbnail always in the same call as its original)
//   ->  remove the claimed names  ->  storage_retire_finish  ->  log.
//
// The claim re-checks "nothing references it" under a per-object lock and from then on every NEW reference to the object is refused by the
// database (EW410), so a writer can no longer save a link to a photo this run is about to delete. A name a writer holds right now is
// skipped by the claim (never waited for) and comes back as a candidate on the next run. A removal that fails KEEPS its claim; the next
// run's recovery sweep retries it. Never delete anything that is not in the list the claim call returned.
//
// Claim hardening (migration 20261215100000, plan docs/superpowers/plans/2026-11-17-storage-claim-hardening.md; the migration awaits the
// owner's production go, the code below works with the old and the new functions):
//   - PAIR RULE (#2197), BOTH purposes: a name is claimable only when the call holds the lock slots of BOTH names of its pair (<k> and
//     <k>.thumb.jpg), and an original is claimed only together with its existing thumbnail (any storage.objects row of that name). An orphan
//     original whose thumbnail is still inside its 8-day grace therefore waits for it (the cron's `skipped` count is higher meanwhile).
//   - STALE ORDER (#2253): storage_retire_stale_claims lists claims whose object is ABSENT first, so the sweep below always reaches them.
//     Every sweep first settles those absent claims (settleAbsentStaleClaims: an all-false finish, never a removal) and only then removes.
//   - CLAIM TIME (#1856): the claim RPC is timed (maxClaimMs) and capped by the database at CLAIM_TIMEOUT_MS; above CLAIM_SLOW_MS the cron
//     reports the run as degraded.
//
// THREE PASSES share one run (one run id, one time budget, one failure-rate abort): the public `photos` bucket (pre-filter
// get_orphan_storage_paths, a thumbnail travels with its original) and the private `movement-documents` bucket (part A; pre-filter
// get_orphan_movement_document_paths, no thumbnails). The movement-documents pass ALWAYS runs its pre-filter before it claims: the claim sees
// only private references, while the pre-filter also protects a copied-but-not-yet-rewritten destination whose row still holds the legacy
// URL (migration 20261019122100, "Orphans"). Candidates for a claim come from that pre-filter and nowhere else. The third pass is the public
// `videos` bucket (pre-filter get_orphan_video_paths, migration 20270314100000, no thumbnails).
//
// SWITCH (notification_registry 'admin' / ORPHAN_CLEANUP_KIND, read with readStorageSwitch): anything but 'on' removes nothing. The cron then
// does a dry run (dryRunOrphanRetirement); retireNow (the Trash purge's immediate clean-up, at the end of this file) defers everything.

import { MOVEMENT_DOCUMENTS_BUCKET } from '@/lib/movements/attachment-ref'
import { parseMediaRef, type MediaBucket } from '@/lib/storage/media-ref'
import { readStorageSwitch } from '@/lib/storage/storage-switch'

/** Service-role client, untyped at the boundary like every cron (the generated Database type is stale — see CLAUDE.md). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export const ORPHAN_BUCKET = 'photos'
export const VIDEOS_BUCKET = 'videos'
const VIDEO_PREFILTER = 'get_orphan_video_paths'
export const ORPHAN_CLEANUP_KIND = 'storage.orphan_cleanup'
/** Media access log rows older than this are pruned by the nightly run. */
export const ACCESS_LOG_KEEP_DAYS = 180
/** retireNow: names per claim call (a claim holds its lock slots for the whole call, and a save on a colliding slot waits for it). */
export const PURGE_CLAIM_BATCH = 20
/** retireNow: no new claim starts after this long; the rest is left to the nightly run. */
export const PURGE_BUDGET_MS = 10_000
/** Names per claim call: the database refuses more (one short transaction). */
export const CLAIM_BATCH = 100
export const STALE_SWEEP_LIMIT = 1000
/**
 * Most settle passes of settleAbsentStaleClaims per bucket and run (each pass settles one page of STALE_SWEEP_LIMIT stale claims). When the cap
 * is hit the stale list is still read once more, but `remaining` may then still hold claims whose object is already gone; the next run continues.
 */
export const STALE_SETTLE_MAX_PASSES = 10
/** A claim batch slower than this degrades the run (the database cancels one at CLAIM_TIMEOUT_MS, below the writers' 8 s lock_timeout). */
export const CLAIM_SLOW_MS = 2000
export const CLAIM_TIMEOUT_MS = 5000
const THUMB_SUFFIX = '.thumb.jpg'
/** Stop starting new batches after this long (the route's maxDuration is 300 s); the rest comes back next night. */
export const DEADLINE_MS = 240_000
/** Strict failure-rate abort: once this many claimed names were attempted, more than the fraction below failing stops the run. */
export const ABORT_MIN_ATTEMPTS = 20
export const ABORT_FAILURE_RATE = 0.2

export interface OrphanRow {
  name: string
  size_bytes: number | null
  folder: string | null
}

/** One bucket's pass: which read-only pre-filter feeds its claims, and whether its objects have thumbnails. */
export interface RetirePass {
  bucket: string
  prefilterRpc: string
  thumbs: boolean
}

/** Order matters: photos first (the big one), then the two small buckets. */
export const RETIRE_PASSES: readonly RetirePass[] = [
  { bucket: ORPHAN_BUCKET, prefilterRpc: 'get_orphan_storage_paths', thumbs: true },
  { bucket: MOVEMENT_DOCUMENTS_BUCKET, prefilterRpc: 'get_orphan_movement_document_paths', thumbs: false },
  { bucket: VIDEOS_BUCKET, prefilterRpc: VIDEO_PREFILTER, thumbs: false },
]

export interface BucketResult {
  candidates: number
  claimed: number
  skipped: number
  deleted: number
  recovered: number
}

export interface RetireResult {
  candidates: number
  claimed: number
  skipped: number
  deleted: number
  bytes: number
  recovered: number
  pruned: number
  failures: string[]
  aborted: boolean
  truncated: boolean
  /** Longest storage_retire_claim rpc of the run in ms (0 when no claim ran). */
  maxClaimMs: number
  byBucket: Record<string, BucketResult>
}

/** Candidates grouped by original: every group is [original, original + '.thumb.jpg'] so a batch never separates the pair (F5). */
export function pairWithThumbs(names: string[]): string[][] {
  const groups = new Map<string, string[]>()
  for (const n of names) {
    const base = n.endsWith(THUMB_SUFFIX) ? n.slice(0, -THUMB_SUFFIX.length) : n
    if (!groups.has(base)) groups.set(base, [base, base + THUMB_SUFFIX])
  }
  return [...groups.values()]
}

/** Split groups into batches of at most `size` names without ever splitting a group. */
export function batchGroups(groups: string[][], size = CLAIM_BATCH): string[][] {
  const batches: string[][] = []
  let cur: string[] = []
  for (const g of groups) {
    if (cur.length > 0 && cur.length + g.length > size) {
      batches.push(cur)
      cur = []
    }
    cur = cur.concat(g)
  }
  if (cur.length > 0) batches.push(cur)
  return batches
}

const folderOf = (name: string) => name.split('/')[0] ?? ''

export interface Progress {
  attempted: number
  failed: number
  deleted: number
  bytes: number
  failures: string[]
  /** storage_cleanup_log rows: the photos folder as before; another bucket's folder is prefixed with its bucket (the table has no bucket column). */
  perFolder: Map<string, { count: number; bytes: number }>
}

export const logFolder = (bucket: string, name: string) => (bucket === ORPHAN_BUCKET ? folderOf(name) : `${bucket}/${folderOf(name)}`)

/**
 * Remove `claimed` from storage and finish the claims. Failures keep the claim (the next run's recovery sweep retries them).
 * `folderFor` names the storage_cleanup_log folder of a removed object (the selfie retention cron logs under `selfie-retention/...`).
 * Returns the claimed names that are confirmed gone (empty when the removal or the finish failed).
 */
export async function removeAndFinish(
  sb: AdminClient,
  bucket: string,
  claimed: string[],
  label: string,
  sizes: Map<string, number>,
  progress: Progress,
  folderFor: (bucket: string, name: string) => string = logFolder,
): Promise<Set<string>> {
  progress.attempted += claimed.length
  const { data, error } = await sb.storage.from(bucket).remove(claimed)
  if (error) {
    // F8: the claim stays ('claimed'); the recovery sweep of the next run retries the removal.
    progress.failed += claimed.length
    progress.failures.push(`${label}: ${error.message}`)
    return new Set()
  }
  const gone = new Set<string>((data ?? []).map((o: { name?: string }) => o?.name).filter((n: unknown): n is string => typeof n === 'string'))
  const { data: finished, error: finishErr } = await sb.rpc('storage_retire_finish', {
    p_bucket: bucket,
    p_names: claimed,
    p_removed: claimed.map((n) => gone.has(n)),
  })
  if (finishErr) {
    progress.failed += claimed.length
    progress.failures.push(`${label} finish: ${finishErr.message}`)
    return new Set()
  }
  // The database moved `finished` claims to 'removed' (removed, or the object was already gone). The rest stay claimed and are retried.
  const done = typeof finished === 'number' ? finished : claimed.length
  progress.deleted += done
  progress.failed += claimed.length - done
  if (done < claimed.length) progress.failures.push(`${label}: ${claimed.length - done} claimed name(s) not removed, kept for the next run`)
  for (const n of claimed) {
    if (!gone.has(n)) continue
    const folder = folderFor(bucket, n)
    const f = progress.perFolder.get(folder) ?? { count: 0, bytes: 0 }
    f.count += 1
    f.bytes += sizes.get(n) ?? 0
    progress.bytes += sizes.get(n) ?? 0
    progress.perFolder.set(folder, f)
  }
  // Every claim finished: a name the storage API did not list was already gone. Otherwise only the listed ones are known to be gone.
  return new Set(done >= claimed.length ? claimed : claimed.filter((n) => gone.has(n)))
}

export const overFailureRate = (p: Progress) => p.attempted >= ABORT_MIN_ATTEMPTS && p.failed / p.attempted > ABORT_FAILURE_RATE

/**
 * Deletion-free settle of the stale claims of one purpose and bucket (#2253): reads storage_retire_stale_claims (absent objects first) and
 * finishes them with every p_removed false, which the database turns into 'removed' only for an object already gone from storage.objects. It
 * never touches Storage. `tally.repaired` grows after EACH finished slice, so a caller that catches a later throw still knows whether the
 * ledger moved. The rpc returns one page of STALE_SWEEP_LIMIT rows, absent objects first, so with more gone-object claims than a page the
 * list is read and settled again until a pass moves nothing, or the page just settled was short (then it showed every stale claim and the
 * re-read can only hold survivors), or STALE_SETTLE_MAX_PASSES passes ran. The last read is `remaining` (the claims whose object still
 * exists, to be removed or reported); after the cap it may still hold gone-object claims, the next run continues. `pending` =
 * remaining.length. An rpc error throws.
 */
export async function settleAbsentStaleClaims(
  sb: AdminClient,
  purpose: 'orphan' | 'retention',
  bucket: string,
  tally: { repaired: number } = { repaired: 0 },
): Promise<{ repaired: number; pending: number; remaining: string[] }> {
  const readStale = async (): Promise<string[]> => {
    const { data, error } = await sb.rpc('storage_retire_stale_claims', { p_purpose: purpose, p_bucket: bucket, p_limit: STALE_SWEEP_LIMIT })
    if (error) throw new Error(`stale claims rpc: ${error.message}`)
    return ((data ?? []) as Array<{ name: string }>).map((r) => r.name)
  }
  let names = await readStale()
  let repaired = 0
  for (let pass = 1; ; pass++) {
    let moved = 0
    for (let i = 0; i < names.length; i += CLAIM_BATCH) {
      const batch = names.slice(i, i + CLAIM_BATCH)
      const { data: finished, error } = await sb.rpc('storage_retire_finish', { p_bucket: bucket, p_names: batch, p_removed: batch.map(() => false) })
      if (error) throw new Error(`settle finish rpc: ${error.message}`)
      const n = typeof finished === 'number' ? finished : 0
      moved += n
      repaired += n
      tally.repaired += n
    }
    if (moved === 0) break
    const fullPage = names.length >= STALE_SWEEP_LIMIT
    names = await readStale()
    if (!fullPage || pass >= STALE_SETTLE_MAX_PASSES) break
  }
  return { repaired, pending: names.length, remaining: names }
}

/**
 * One whole run over `passes` (default: photos, then movement-documents). Throws when an rpc fails (the cron records `failed`) - after the
 * work already done is logged; returns `aborted: true` after a strict failure-rate stop.
 */
export async function runOrphanRetirement(
  sb: AdminClient,
  opts: { now?: () => number; runId?: string; passes?: readonly RetirePass[] } = {},
): Promise<RetireResult> {
  const now = opts.now ?? Date.now
  const startedAt = now()
  const runId = opts.runId ?? crypto.randomUUID()
  const passes = opts.passes ?? RETIRE_PASSES
  const progress: Progress = { attempted: 0, failed: 0, deleted: 0, bytes: 0, failures: [], perFolder: new Map() }
  const byBucket: Record<string, BucketResult> = Object.fromEntries(
    passes.map((p) => [p.bucket, { candidates: 0, claimed: 0, skipped: 0, deleted: 0, recovered: 0 }]),
  )
  let aborted = false
  let truncated = false
  let maxClaimMs = 0
  let fatal: Error | null = null

  try {
    // 1. Recovery sweep per bucket: claims an earlier run took and did not finish (crash, failed removal). Settle the ones whose object is
    //    already gone FIRST (deletion-free, #2253: they count as recovered only, never as removal attempts), then remove the rest. Both
    //    buckets are swept before any new claim is made.
    for (const pass of passes) {
      const settled = await settleAbsentStaleClaims(sb, 'orphan', pass.bucket)
      byBucket[pass.bucket].recovered += settled.repaired
      const staleNames = settled.remaining
      for (let i = 0; i < staleNames.length && !aborted; i += CLAIM_BATCH) {
        if (now() - startedAt > DEADLINE_MS) { truncated = true; break }
        const before = progress.deleted
        await removeAndFinish(sb, pass.bucket, staleNames.slice(i, i + CLAIM_BATCH), `recovery ${pass.bucket === ORPHAN_BUCKET ? '' : pass.bucket + ' '}${i / CLAIM_BATCH + 1}`, new Map(), progress)
        byBucket[pass.bucket].recovered += progress.deleted - before
        aborted = overFailureRate(progress)
      }
    }

    for (const pass of passes) {
      if (aborted) break
      const res = byBucket[pass.bucket]
      const tag = pass.bucket === ORPHAN_BUCKET ? '' : `${pass.bucket} `

      // 2. Read-only pre-filter, ALWAYS before a claim: the claim re-decides everything under the locks, but the candidates come only from here.
      const { data: orphans, error: rpcErr } = await sb.rpc(pass.prefilterRpc, { limit_n: 5000 })
      if (rpcErr) throw new Error(`${tag}rpc: ${rpcErr.message}`)
      const rows = (orphans ?? []) as OrphanRow[]
      res.candidates = rows.length
      const sizes = new Map<string, number>(rows.map((r) => [r.name, Number(r.size_bytes ?? 0)]))

      // 3. claim -> remove -> finish, one batch at a time (shared time budget and failure-rate abort).
      const names = rows.map((r) => r.name)
      const batches = pass.thumbs ? batchGroups(pairWithThumbs(names)) : batchGroups(names.map((n) => [n]))
      for (let i = 0; i < batches.length && !aborted; i++) {
        if (now() - startedAt > DEADLINE_MS) { truncated = true; break }
        const claimStart = now()
        const { data: claimed, error: claimErr } = await sb.rpc('storage_retire_claim', {
          p_bucket: pass.bucket, p_names: batches[i], p_purpose: 'orphan', p_run_id: runId,
        })
        const claimMs = now() - claimStart
        if (claimErr) throw new Error(`${tag}claim rpc (batch ${i + 1}, ${claimMs} ms): ${claimErr.message}`)
        maxClaimMs = Math.max(maxClaimMs, claimMs)
        const got = ((claimed ?? []) as string[]).filter((n) => batches[i].includes(n))   // never remove a name the call did not ask about
        res.claimed += got.length
        res.skipped += batches[i].length - got.length
        if (got.length === 0) continue
        const before = progress.deleted
        await removeAndFinish(sb, pass.bucket, got, `${tag}batch ${i + 1}`, sizes, progress)
        res.deleted += progress.deleted - before
        aborted = overFailureRate(progress)
      }
    }
  } catch (e) {
    fatal = e instanceof Error ? e : new Error(String(e))
  }

  // 4. Log what was actually removed, per folder (a zero run logs one null-folder row, as before).
  const logErrors: string[] = []
  if (progress.perFolder.size === 0 && !fatal) {
    const { error } = await sb.from('storage_cleanup_log').insert({ folder: null, deleted_count: 0, deleted_bytes: 0 })
    if (error) logErrors.push(`log: ${error.message}`)
  }
  for (const [folder, f] of progress.perFolder) {
    const { error } = await sb.from('storage_cleanup_log').insert({ folder, deleted_count: f.count, deleted_bytes: f.bytes })
    if (error) logErrors.push(`log ${folder}: ${error.message}`)
  }
  if (fatal) throw fatal

  // 5. Housekeeping: orphan rows older than 400 days (a failure here is reported, never fatal).
  let pruned = 0
  const { data: prunedN, error: pruneErr } = await sb.rpc('storage_retire_prune', { p_days: 400 })
  if (pruneErr) logErrors.push(`prune: ${pruneErr.message}`)
  else if (typeof prunedN === 'number') pruned = prunedN

  const sum = (k: keyof BucketResult) => Object.values(byBucket).reduce((a, b) => a + b[k], 0)
  return {
    candidates: sum('candidates'),
    claimed: sum('claimed'),
    skipped: sum('skipped'),
    deleted: progress.deleted,
    bytes: progress.bytes,
    recovered: sum('recovered'),
    pruned,
    failures: [...progress.failures, ...logErrors],
    aborted,
    truncated,
    maxClaimMs,
    byBucket,
  }
}

export interface DryRunResult {
  /** Absent-object claims settled (deletion-free). */
  recovered: number
  /** Stale claims whose object still exists; they are removed only when the switch is on. */
  stale_pending: number
  /** Objects per log folder a real run would ask to claim. A SAMPLE, not a total: the API returns at most 1,000 rows per pre-filter. */
  candidates_sample: Record<string, number>
}

/**
 * The run with the switch off: settle the stale claims whose object is already gone, then read both pre-filters. No claim, no
 * storage removal (recovery sweep included), no cleanup log row. An rpc error throws.
 */
export async function dryRunOrphanRetirement(sb: AdminClient, passes: readonly RetirePass[] = RETIRE_PASSES): Promise<DryRunResult> {
  const out: DryRunResult = { recovered: 0, stale_pending: 0, candidates_sample: {} }
  for (const pass of passes) {
    const settled = await settleAbsentStaleClaims(sb, 'orphan', pass.bucket)
    out.recovered += settled.repaired
    out.stale_pending += settled.pending
  }
  for (const pass of passes) {
    const { data, error } = await sb.rpc(pass.prefilterRpc, { limit_n: 5000 })
    // PGRST202: the database does not have the video pre-filter yet (the switch row is then missing too, so the run reports degraded).
    if (error?.code === 'PGRST202' && pass.prefilterRpc === VIDEO_PREFILTER) continue
    if (error) throw new Error(`${pass.bucket === ORPHAN_BUCKET ? '' : `${pass.bucket} `}rpc: ${error.message}`)
    for (const r of (data ?? []) as OrphanRow[]) {
      const folder = logFolder(pass.bucket, r.name)
      out.candidates_sample[folder] = (out.candidates_sample[folder] ?? 0) + 1
    }
  }
  return out
}

/**
 * Prune media access log rows older than ACCESS_LOG_KEEP_DAYS. Never throws: `failure` is fixed text for the run result. A database
 * without the table has nothing to prune (no failure).
 */
export async function pruneMediaAccessLog(sb: AdminClient, now: number = Date.now()): Promise<{ pruned: number; failure: string | null }> {
  const cutoff = new Date(now - ACCESS_LOG_KEEP_DAYS * 86_400_000).toISOString()
  try {
    const { error, count } = await sb.from('media_access_log').delete({ count: 'exact' }).lt('at', cutoff)
    if (!error) return { pruned: count ?? 0, failure: null }
    // PGRST205 (API schema cache) / 42P01 (database): the table is not there.
    if (error.code === 'PGRST205' || error.code === '42P01') return { pruned: 0, failure: null }
    console.error('[cron] access log prune failed', { error })
  } catch (e) {
    console.error('[cron] access log prune failed', { error: e })
  }
  return { pruned: 0, failure: 'access log prune failed' }
}

/** One stored media value and the default bucket of the column it came from. */
export interface MediaValue {
  value: string | null | undefined
  bucket: MediaBucket
}

/** Counts of the DISTINCT PHOTO AND VIDEO OBJECTS asked for (thumbnails are not counted unless a value names one): the three add up to that number. */
export interface RetireNowResult {
  removed: number
  failed: number
  /** Not removed now (still in use, too new, busy, already gone, switch not on, out of time, error): left to the nightly run. */
  deferred: number
}

const trashLogFolder = (bucket: string, name: string) => `trash/${logFolder(bucket, name)}`

/**
 * Remove, right away, the photos and videos that rows just deleted for good were naming: the same claim -> remove -> finish protocol as the
 * nightly run, so an object any other row still names stays. Photos and videos buckets only. Never throws: the caller's delete has already happened.
 */
export async function retireNow(
  sb: AdminClient,
  refs: readonly MediaValue[],
  opts: { budgetMs?: number; now?: () => number; runId?: string } = {},
): Promise<RetireNowResult> {
  const budgetMs = opts.budgetMs ?? PURGE_BUDGET_MS
  const now = opts.now ?? Date.now
  const startedAt = now()
  const keys: Record<MediaBucket, Set<string>> = { photos: new Set(), videos: new Set() }
  for (const { value, bucket } of refs) {
    const ref = parseMediaRef(value, bucket)
    if (ref) keys[ref.bucket].add(ref.key)
  }
  const total = keys.photos.size + keys.videos.size
  let removed = 0
  let failed = 0
  if (total === 0) return { removed, failed, deferred: 0 }
  const progress: Progress = { attempted: 0, failed: 0, deleted: 0, bytes: 0, failures: [], perFolder: new Map() }

  try {
    if ((await readStorageSwitch(sb, ORPHAN_CLEANUP_KIND)) === 'on') {
      const runId = opts.runId ?? crypto.randomUUID()
      // only photos have thumbnails
      const jobs = [
        ...batchGroups(pairWithThumbs([...keys.photos]), PURGE_CLAIM_BATCH).map((batch) => ({ bucket: ORPHAN_BUCKET as MediaBucket, batch })),
        ...batchGroups([...keys.videos].map((k) => [k]), PURGE_CLAIM_BATCH).map((batch) => ({ bucket: VIDEOS_BUCKET as MediaBucket, batch })),
      ]
      for (const { bucket, batch } of jobs) {
        if (now() - startedAt >= budgetMs) break
        const { data: claimed, error } = await sb.rpc('storage_retire_claim', {
          p_bucket: bucket, p_names: batch, p_purpose: 'orphan', p_run_id: runId,
        })
        if (error) {
          console.error('[storage] immediate photo removal: claim failed', { error })
          break
        }
        const got = ((claimed ?? []) as string[]).filter((n) => batch.includes(n))   // never remove a name the call did not ask about
        if (got.length === 0) continue
        const mine = got.filter((n) => keys[bucket].has(n))
        try {
          const gone = await removeAndFinish(sb, bucket, got, 'purge', new Map(), progress, trashLogFolder)
          const done = mine.filter((n) => gone.has(n)).length
          removed += done
          failed += mine.length - done
        } catch (e) {
          failed += mine.length
          console.error('[storage] immediate photo removal: removal failed', { error: e })
        }
      }
    }
    for (const [folder, f] of progress.perFolder) {
      // deleted_bytes null: nothing was listed first, so the size is unknown (not zero)
      const { error } = await sb.from('storage_cleanup_log').insert({ folder, deleted_count: f.count, deleted_bytes: null })
      if (error) console.error('[storage] immediate photo removal: log failed', { error })
    }
  } catch (e) {
    console.error('[storage] immediate photo removal stopped', { error: e })
  }
  return { removed, failed, deferred: total - removed - failed }
}
