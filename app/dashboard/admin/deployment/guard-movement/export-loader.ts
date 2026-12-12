// app/dashboard/admin/deployment/guard-movement/export-loader.ts
//
// Full-filtered export loader for the supervisor portal's Movements & Requests
// tables (the admin queue's CSV export moved to lib/movements/export-selection.ts,
// which reads through the queue's own select-all filter path).
// Originally the admin queue loader (Task 19a).
// Re-runs the page query WITHOUT pagination, fetching ALL matching rows via
// fetchAllRows (chunked paging) — no 5 000-row cap. Loaded on demand from
// the portal's export-actions.ts when the user clicks "Download CSV".
//
// Filters mirrored from page.tsx / the portal Records params
// (lib/movements/records-params.ts — same semantics as
// lib/movements/records-query.ts):
//   - `det`       → detachment_id equality
//   - `type`      → movement_type equality
//   - `status`    → review_status equality; the portal-only synthetic
//                   `status='out'` is applied IN-MEMORY (this loader queries
//                   guard_movement_reports directly, which has no
//                   guard_status view column): rows kept when the guard is
//                   CURRENTLY out (employees.status ∈ EMPLOYEE_OUT_STATUSES)
//                   AND review_status ∈ APPLIED_OUT_REVIEW — same precedent
//                   as the in-memory `q` filter below.
//   - `startDate` → effective_date >= startDate
//   - `endDate`   → expected_return <= endDate
//   - `q`         → in-memory guard name / guard_code substring filter (same
//                   as the page — PostgREST can't narrow parent rows via an
//                   embedded column filter for this schema, so we replicate
//                   the post-fetch approach).
//   - `trainingGap` → `training_warning IS NOT NULL` (assignment_order rows
//                   filed with an incomplete/overdue enforced-training
//                   requirement — see lib/movements/training-warning.ts). The
//                   export also adds a "Training Gap" column (one-line
//                   summary via trainingWarningSummary, empty when null) so
//                   the CSV stays self-explanatory regardless of the filter.
//
// Intentionally NOT mirrored (view-only toggles, not primary filters):
//   - Per-section date filters (from/to, pending_from/pending_to,
//     flagged_from/flagged_to) — these are section-specific UI toggles that
//     would silently exclude rows from a cross-status export.
//   - sort — export is ordered by created_at desc (natural insert order).
//
// `scopeIds` (optional) — supervisor-portal scoping. When provided, ANDed
// onto the base query as `.in('detachment_id', scopeIds)` (the
// guard_movement_reports table has a top-level detachment_id column, same
// one the `det` filter above targets). The admin queue (guard-movement
// export-actions.ts) never passes it; only the portal export actions
// (app/dashboard/supervisors-portal/movements-requests/export-actions.ts) do,
// after re-deriving the caller's scope server-side.
//
// Client-safe column definitions / types live in export-columns.ts (no server
// imports there) so the GuardMovementClient can import them without pulling
// next/headers into the browser bundle.

import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { EMPLOYEE_OUT_STATUSES } from '@/lib/employee-statuses'
import { APPLIED_OUT_REVIEW } from '@/lib/movements/records-query'
import { trainingWarningSummary } from '@/lib/movements/training-warning'
export type { GuardMovementExportRow } from './export-columns'
export { exportColumns, exportFilename } from './export-columns'
import type { GuardMovementExportRow } from './export-columns'

// ── Main loader ──────────────────────────────────────────────────────────────

export async function loadAllForExport(params: {
  searchParams?: Record<string, string | undefined>
  /** Supervisor-portal scope — intersected via `.in('detachment_id', …)`.
   *  null/undefined = no scoping (admin export). */
  scopeIds?: string[] | null
}): Promise<GuardMovementExportRow[]> {
  const sp = params.searchParams ?? {}
  const det       = sp.det?.trim() || null
  const type      = sp.type?.trim() || null
  const status    = sp.status?.trim() || null
  const startDate = sp.startDate?.trim() || null
  const endDate   = sp.endDate?.trim() || null
  const trainingGap = sp.trainingGap?.trim() === '1'
  const q         = sp.q?.trim() ?? ''
  const scopeIds = params.scopeIds ?? null

  const supabase = await createClient()

  // Fresh filtered query per page (builders are single-use); fetchAllRows
  // pages through all matches with no row cap.
  const buildQuery = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query = (supabase as any)
      .from('guard_movement_reports')
      .select(
        `id, movement_type, review_status, effective_date, expected_return,
         notes, created_at, reviewed_at, ao_control_no, training_warning,
         guard_id,
         employees!guard_id(full_name, guard_code),
         detachments!detachment_id(name)`,
      )
      .order('created_at', { ascending: false })

    if (det)      query = query.eq('detachment_id', det)
    if (type)     query = query.eq('movement_type', type)
    // 'out' is a synthetic status resolved in-memory below (no guard_status
    // column on the base table); plain values filter server-side, matching
    // lib/movements/records-query.ts.
    if (status && status !== 'out') query = query.eq('review_status', status)
    if (startDate) query = query.gte('effective_date', startDate)
    if (endDate)   query = query.lte('expected_return', endDate)
    if (trainingGap) query = query.not('training_warning', 'is', null)
    // wide-scope-ok: scopeIds is supervisor-portal only (max 26); null for admins, so the filter is skipped
    if (scopeIds) query = query.in('detachment_id', scopeIds)
    return query
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let rawRows = await fetchAllRows<any>(buildQuery)

  // status='out' — mirror the records view's semantics in-memory (same
  // precedent as the q filter below): the movement has actually been applied
  // (APPLIED_OUT_REVIEW) AND its guard is CURRENTLY out (employees.status ∈
  // EMPLOYEE_OUT_STATUSES). The out-check keys on the guard's status ONLY —
  // deliberately NOT on the guard's current detachment_id — because the view
  // (v_guard_movement_queue.guard_status) does the same: a scoped movement
  // whose guard has since transferred elsewhere still counts. Live-verified:
  // a detachment-scoped employees fetch undercounts vs the table (29 vs 26
  // on the densest scope). Guard ids come from the already-scoped rows, so
  // the id list is bounded by the export size; selectInChunks keeps each
  // .in() under the URL-length rule regardless.
  if (status === 'out') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rawRows = rawRows.filter((r: any) => r.guard_id && APPLIED_OUT_REVIEW.includes(r.review_status))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const guardIds = Array.from(new Set(rawRows.map((r: any) => r.guard_id as string)))
    const outRows = await selectInChunks<{ id: string }>(guardIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('employees')
        .select('id')
        .in('id', chunk)
        .in('status', EMPLOYEE_OUT_STATUSES as readonly string[]),
    )
    const outGuardIds = new Set(outRows.map((r) => r.id))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rawRows = rawRows.filter((r: any) => outGuardIds.has(r.guard_id))
  }

  // In-memory q filter — mirrors the page's applyQ() which searches
  // guard_name and guard_code post-fetch (PostgREST can't narrow parent
  // rows cleanly via the embedded employees join without !inner, but we
  // don't use !inner here because we want rows with no guard link to still
  // appear).
  if (q) {
    const lower = q.toLowerCase()
    rawRows = rawRows.filter((r: any) => {
      const guard = r.employees as { full_name?: string; guard_code?: string } | null
      const name = guard?.full_name?.toLowerCase() ?? ''
      const code = guard?.guard_code?.toLowerCase() ?? ''
      return name.includes(lower) || code.includes(lower)
    })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return rawRows.map((r: any) => {
    const guard = r.employees as { full_name?: string | null; guard_code?: string | null } | null
    const det   = r.detachments as { name?: string | null } | null
    return {
      guard_code:      guard?.guard_code ?? '',
      guard_name:      guard?.full_name  ?? '—',
      movement_type:   r.movement_type   ?? '',
      detachment:      det?.name         ?? '—',
      status:          r.review_status   ?? '',
      effective_date:  r.effective_date  ?? '',
      expected_return: r.expected_return ?? '',
      notes:           r.notes           ?? '',
      filed_at:        r.created_at      ?? '',
      reviewed_at:     r.reviewed_at     ?? '',
      ao_control_no:   r.ao_control_no   ?? '',
      training_warning: r.training_warning ? trainingWarningSummary(r.training_warning) : '',
    }
  })
}
