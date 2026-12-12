// Server-side helper that reconciles `unmanned_post_reviews` rows with the
// live-computed set of (detachment, work_date, shift) gaps for a period.
//
// Called from the ?type=unmanned and ?type=all page-loader branches. Three
// operations, run in order:
//
//   1. INSERT new pending rows for gaps that have no existing row at all
//   2. UPDATE expected/actual counts on existing pending rows whose snapshot
//      drifted (e.g. DTR caught up since last load — present count changed)
//   3. AUTO-CLOSE pending rows whose gap no longer exists (gap closed
//      between materialization and now) by flipping them to 'approved'
//      with a [auto-close] reviewer_notes prefix
//
// Approved / denied / audited_approved rows are never touched — their
// snapshots stay frozen for audit trail.

import 'server-only'
import { gapKey, type GapRow } from './compute-gaps'
import { IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'

// Loosely typed because the page already uses `(supabase as any)` for the
// generated Database type lag. Keep it consistent.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = any

export type MaterializeResult = {
  insertedCount: number
  refreshedCount: number
  autoClosedCount: number
}

// The prefix is what readers match on (the SA activity feed excludes auto-closed rows by it); the note is built from it so they cannot drift.
export const AUTO_CLOSE_NOTE_PREFIX = '[auto-close]'
const AUTO_CLOSE_NOTE = `${AUTO_CLOSE_NOTE_PREFIX} gap resolved before review (present ≥ authorized).`

export async function materializeUnmannedReviewsForPeriod(
  supabase: SupabaseLike,
  args: {
    visibleDetachmentIds: string[]
    periodStart: string   // yyyy-mm-dd
    periodEnd: string
    gaps: GapRow[]
  },
): Promise<MaterializeResult> {
  const { visibleDetachmentIds, periodStart, periodEnd, gaps } = args
  if (!visibleDetachmentIds.length) {
    return { insertedCount: 0, refreshedCount: 0, autoClosedCount: 0 }
  }

  type ExistingRow = {
    id: string
    detachment_id: string
    work_date: string
    shift: 'DS' | 'NS'
    review_status: 'pending' | 'approved' | 'denied' | 'audited_approved'
    expected_count: number
    actual_count: number
  }

  // Step 1: fetch existing rows in scope. Chunk the detachment_id .in() so a
  // wide scope (up to ~300 ids) doesn't trip the Vercel URL-length cliff
  // (CLAUDE.md); the work_date range filters stay inside each chunk's builder.
  // Error-aware (NOT selectInChunks, which swallows per-chunk errors) so a
  // genuine fetch failure throws loudly here instead of silently classifying
  // existing rows as "to insert" and surfacing later as a unique-violation.
  const existingChunks: string[][] = []
  for (let i = 0; i < visibleDetachmentIds.length; i += IN_CHUNK_SIZE) {
    existingChunks.push(visibleDetachmentIds.slice(i, i + IN_CHUNK_SIZE))
  }
  const existingResults = await Promise.all(
    existingChunks.map((chunk) =>
      supabase
        .from('unmanned_post_reviews')
        .select('id, detachment_id, work_date, shift, review_status, expected_count, actual_count')
        .in('detachment_id', chunk)
        .gte('work_date', periodStart)
        .lte('work_date', periodEnd),
    ),
  )
  const existing: ExistingRow[] = []
  for (const { data, error: selErr } of existingResults) {
    if (selErr) throw new Error(`materializeUnmannedReviewsForPeriod (select): ${selErr.message}`)
    if (data) existing.push(...(data as ExistingRow[]))
  }

  const existingMap = new Map<string, ExistingRow>()
  for (const r of ((existing ?? []) as ExistingRow[])) {
    existingMap.set(gapKey(r.detachment_id, r.work_date, r.shift), r)
  }
  const gapByKey = new Map<string, GapRow>()
  for (const g of gaps) gapByKey.set(gapKey(g.detachmentId, g.workDate, g.shift), g)

  // Step 2: classify
  const toInsert: Array<{ detachment_id: string; work_date: string; shift: string; expected_count: number; actual_count: number; review_status: 'pending' }> = []
  const toRefresh: Array<{ id: string; expected_count: number; actual_count: number }> = []
  const toAutoClose: string[] = []

  for (const [k, gap] of gapByKey) {
    const exist = existingMap.get(k)
    if (!exist) {
      toInsert.push({
        detachment_id:  gap.detachmentId,
        work_date:      gap.workDate,
        shift:          gap.shift,
        expected_count: gap.expectedCount,
        actual_count:   gap.actualCount,
        review_status:  'pending',
      })
    } else if (
      exist.review_status === 'pending' &&
      (exist.expected_count !== gap.expectedCount || exist.actual_count !== gap.actualCount)
    ) {
      toRefresh.push({ id: exist.id, expected_count: gap.expectedCount, actual_count: gap.actualCount })
    }
  }

  for (const [k, exist] of existingMap) {
    if (exist.review_status !== 'pending') continue
    if (!gapByKey.has(k)) toAutoClose.push(exist.id)
  }

  // Step 3a: INSERT new pending rows.
  //
  // Idempotent on the (detachment_id, work_date, shift) unique key via
  // ON CONFLICT DO NOTHING (`ignoreDuplicates: true`). This branch runs on a
  // GET render of ?type=unmanned / ?type=all, so concurrent loads of the same
  // period (a second tab, a refresh, or Next.js link-prefetch firing a render
  // before the click) each read the existing set BEFORE the other's insert
  // lands, classify the same gaps as "new", and race to INSERT the same keys.
  // A plain INSERT made the loser throw a unique-violation that 500'd the whole
  // page (Sentry EWIAPP-10). DO NOTHING — not DO UPDATE — means any row the
  // racing read missed (including a frozen approved/denied/audited_approved
  // one) is left untouched, preserving this file's never-touch-decided-rows
  // contract. `.select('id')` returns only genuinely-inserted rows, so
  // insertedCount stays accurate (conflicted rows are skipped, not counted).
  let insertedCount = 0
  if (toInsert.length) {
    const { error: insErr, data: ins } = await supabase
      .from('unmanned_post_reviews')
      .upsert(toInsert, {
        onConflict: 'detachment_id,work_date,shift',
        ignoreDuplicates: true,
      })
      .select('id')
    if (insErr) throw new Error(`materializeUnmannedReviewsForPeriod (insert): ${insErr.message}`)
    insertedCount = ins?.length ?? 0
  }

  // Step 3b: UPDATE refresh — group by (expected, actual) tuple so similar
  // rows batch into one UPDATE rather than N round-trips. Belt-and-suspenders
  // .eq('review_status', 'pending') keeps a concurrent decision safe.
  let refreshedCount = 0
  if (toRefresh.length) {
    const groups = new Map<string, string[]>()
    for (const r of toRefresh) {
      const k = `${r.expected_count}|${r.actual_count}`
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k)!.push(r.id)
    }
    for (const [k, ids] of groups) {
      const [exp, act] = k.split('|').map(Number)
      // Chunk the id .in() when it could exceed the URL-length cliff
      // (CLAUDE.md); below the threshold a single round-trip is fine.
      const idBatches: string[][] = []
      if (ids.length > 100) {
        for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) idBatches.push(ids.slice(i, i + IN_CHUNK_SIZE))
      } else {
        idBatches.push(ids)
      }
      for (const batch of idBatches) {
        const { error: refErr, data: refreshed } = await supabase
          .from('unmanned_post_reviews')
          .update({ expected_count: exp, actual_count: act })
          .in('id', batch)
          .eq('review_status', 'pending')
          .select('id')
        if (refErr) throw new Error(`materializeUnmannedReviewsForPeriod (refresh): ${refErr.message}`)
        refreshedCount += refreshed?.length ?? 0
      }
    }
  }

  // Step 3c: AUTO-CLOSE stale pending rows
  let autoClosedCount = 0
  if (toAutoClose.length) {
    // Chunk the id .in() when it could exceed the URL-length cliff (CLAUDE.md).
    const closeBatches: string[][] = []
    if (toAutoClose.length > 100) {
      for (let i = 0; i < toAutoClose.length; i += IN_CHUNK_SIZE) closeBatches.push(toAutoClose.slice(i, i + IN_CHUNK_SIZE))
    } else {
      closeBatches.push(toAutoClose)
    }
    const closeNote = AUTO_CLOSE_NOTE
    const closeAt = new Date().toISOString()
    for (const batch of closeBatches) {
      const { error: closeErr, data: closed } = await supabase
        .from('unmanned_post_reviews')
        .update({
          review_status: 'approved',
          reviewer_notes: closeNote,
          reviewed_at:    closeAt,
        })
        .in('id', batch)
        .eq('review_status', 'pending')
        .select('id')
      if (closeErr) throw new Error(`materializeUnmannedReviewsForPeriod (auto-close): ${closeErr.message}`)
      autoClosedCount += closed?.length ?? 0
    }
  }

  return { insertedCount, refreshedCount, autoClosedCount }
}
