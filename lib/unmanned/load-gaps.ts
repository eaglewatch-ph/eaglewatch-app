// Shared loader for the unmanned-post gap inputs: IDOF authorized headcount +
// DTR present headcount for a detachment scope and date range, fed through
// computeUnmannedGaps().
//
// Extracted so the Manpower Deviation page (?type=unmanned and ?type=all) and
// the nightly `unmanned-materialize` cron compute gaps from the SAME reads.
// They MUST agree: the cron writes pending rows and the page auto-closes any
// pending row whose gap it can no longer see, so two different readings of the
// same day would have the page silently closing rows the cron just filed.
//
// ⚠️ Both reads are paged with fetchAllRows. They look like ordinary selects,
// but PostgREST caps a response at 1000 rows and `.limit()` does NOT override
// it (CLAUDE.md) — a 7-day DTR window is already ~1,600 rows. A truncated DTR
// read undercounts `present`, which does not error: it invents unmanned posts
// for every detachment whose rows fell off the end of page one.

import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { countLedgerForStore, isSavedCountStandIn } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import type { IdofEntry } from '@/types/master-lists'
import {
  computeUnmannedGaps,
  expandDateRange,
  type GapRow,
  type IdofRow,
} from './compute-gaps'

// Loosely typed because the callers already use `(supabase as any)` for the
// generated Database type lag. Keep it consistent.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = any

/**
 * Scope a gap read to a detachment set WITHOUT a giant `detachment_id` .in()
 * list (Vercel truncates past ~100 ids — CLAUDE.md). `client` mode filters the
 * inner `detachments` embed on client_id (1–2 ids, tiny URL); `dets` mode is a
 * small SA / single-detachment subset filtered directly. Structurally
 * identical to the Manpower Deviation page's local `DetScope`.
 */
export type UnmannedScope =
  | { mode: 'client'; clientIds: string[] }
  | { mode: 'dets'; detIds: string[] }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function scoped<Q extends { in: (col: string, vals: any[]) => Q }>(q: Q, scope: UnmannedScope): Q {
  return scope.mode === 'client'
    // wide-scope-ok: client mode filters client_id (1-2 ids, the deliberate indirection); dets mode is an SA subset
    ? q.in('detachments.client_id', scope.clientIds)
    // wide-scope-ok: client mode filters client_id (1-2 ids, the deliberate indirection); dets mode is an SA subset
    : q.in('detachment_id', scope.detIds)
}

type StoreLite = { id: string; client_id: string | null; ds_count: number | null; ns_count: number | null; status: string; start_date: string | null }

type DtrLite = {
  guard_id: string
  detachment_id: string
  work_date: string
  status: string
  shift: string | null
}

export async function loadUnmannedGaps(
  supabase: SupabaseLike,
  args: {
    /** How to narrow the two reads. */
    scope: UnmannedScope
    /** The detachments gaps may be reported for (the loop domain). */
    detachmentIds: string[]
    /** yyyy-mm-dd, inclusive. */
    from: string
    /** yyyy-mm-dd, inclusive. */
    to: string
  },
): Promise<GapRow[]> {
  const { scope, detachmentIds, from, to } = args
  if (!detachmentIds.length) return []

  const [idofRows, dtrRows, storeRows, permanentCovered] = await Promise.all([
    fetchAllRows<IdofRow>(() =>
      scoped(
        supabase
          .from('idof_entries')
          .select('*, detachments!detachment_id!inner(client_id)')
          // Both post types: computeUnmannedGaps nets the signed lines per
          // date and clamps once, so a gap is judged against EFFECTIVE
          // authorization — an approved augmentation post left unmanned is a
          // real gap, a temporarily reduced post is not (owner decision 2026-09-24).
          .in('post_type', ['permanent', 'temporary']),
        scope,
      ),
    ),
    fetchAllRows<DtrLite>(() =>
      scoped(
        supabase
          .from('dtr_entries')
          .select('guard_id, detachment_id, work_date, status, shift, detachments!detachment_id!inner(client_id)'),
        scope,
      )
        .gte('work_date', from)
        .lte('work_date', to),
    ),
    // The IDOF read above starts from idof_entries, so it can never find a store with NO IDOF rows. Read the stores
    // themselves (same scope) for their saved counts + status, so an active store no permanent IDOF covers still gets
    // its saved-count stand-in (CLAUDE.md invariant #3). Paged; throws on .error like the other reads.
    fetchAllRows<StoreLite>(() => {
      const q = supabase.from('detachments').select('id, client_id, ds_count, ns_count, status, start_date')
      // wide-scope-ok: client mode filters client_id (1-2 ids); dets mode is an SA subset (same scope as the reads above)
      return scope.mode === 'client' ? q.in('client_id', scope.clientIds) : q.in('id', scope.detIds)
    }),
    // (b) the IDOF read is range/scope filtered, so "is the store covered" is the date-free permanent read.
    loadPermanentCoverage(supabase, detachmentIds),
  ])

  // Append each in-loop store's stand-in (only for a store that uses its saved counts) to the rows compute-gaps nets.
  const idofsByStore = new Map<string, IdofEntry[]>()
  for (const r of idofRows) {
    const list = idofsByStore.get(r.detachment_id) ?? []
    list.push(r as unknown as IdofEntry)
    idofsByStore.set(r.detachment_id, list)
  }
  const inLoop = new Set(detachmentIds)
  const standIns: IdofRow[] = []
  for (const st of storeRows) {
    if (!inLoop.has(st.id)) continue
    const rows = idofsByStore.get(st.id) ?? []
    standIns.push(...(countLedgerForStore(rows, st, permanentCovered.has(st.id)).filter(isSavedCountStandIn) as unknown as IdofRow[]))
  }

  // Count DISTINCT guards present per (det, date, shift) — the legacy logic
  // Set-dedupes guard_ids before counting, because a guard can hold more than
  // one DTR row for a date (a split shift, a corrected entry).
  const presentSets = new Map<string, Set<string>>()
  for (const r of dtrRows) {
    if (r.status !== 'present') continue
    if (r.shift !== 'DS' && r.shift !== 'NS') continue
    const k = `${r.detachment_id}|${r.work_date}|${r.shift}`
    if (!presentSets.has(k)) presentSets.set(k, new Set())
    presentSets.get(k)!.add(r.guard_id)
  }
  const presentByKey = new Map<string, number>()
  for (const [k, set] of presentSets) presentByKey.set(k, set.size)

  return computeUnmannedGaps({
    visibleDetachmentIds: detachmentIds,
    idofs: [...idofRows, ...standIns],
    presentByKey,
    dates: expandDateRange(from, to),
  })
}
