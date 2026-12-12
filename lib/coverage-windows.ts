// lib/coverage-windows.ts
//
// The signed-in viewer's own temporary-coverage windows (dar_supervisor_coverage), for READ paths that must agree with the
// row-scope RLS of migrations 20261201100000..100300. The policies admit a covering SA / supervisor to a row only when
//   row detachment = a window's detachment  AND  the row's Manila date lies in that window (inclusive both ends),
// over the caller's NON-revoked windows, past ones included (a row dated inside a past window stays readable), matched on the
// covering employee by user_id OR linked_user_ids (viewer_coverage_window_* in 20261201100000).
//
// This is the app-side twin: the same table, the same revoked_at / alias / inclusive-date rules. It is a READ widening only.
// Coverers READ but never edit (owner decision 2026-11-14): UIR approve / reject / edit and every DTR write / confirm / edit
// path keep their own-sites-only gates and must not call anything here.
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { CoverageWindow } from '@/lib/coverage-windows-core'

type CoverageRow = {
  id: string
  detachment_id: string
  covering_from: string
  covering_until: string
  employees: { user_id: string | null; linked_user_ids: string[] | null } | null
}

/**
 * Every non-revoked coverage window of `userId` (alias-aware). `{ ok: false }` on a failed read: callers decide (a read path
 * degrades to its own scope, never to "covers everything"); the failure is logged here with a constant message.
 *
 * dar_cov_read lets the covering employee read their own rows and a primary supervisor read their detachments' rows, so the
 * alias test runs here, in plain JS, over the embedded employee (the same shape lib/dar-scope.ts reads).
 *
 * `bounds` (PHT dates, YYYY-MM-DD, inclusive) keeps only windows that OVERLAP the period (start on or before `to`, end on or after
 * `from`, the filter lib/dar-scope.ts uses): a caller that knows its period or its row's date never pages the whole coverage history
 * (#2172). Omit a side for an open end; omit both for the whole non-revoked history.
 */
export async function loadViewerCoverageWindows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  bounds: { from?: string | null; to?: string | null } = {},
): Promise<{ ok: true; windows: CoverageWindow[] } | { ok: false }> {
  try {
    const rows = await fetchAllRows<CoverageRow>(
      () => {
        let q = supabase
          .from('dar_supervisor_coverage')
          .select('id, detachment_id, covering_from, covering_until, employees!covering_employee_id(user_id, linked_user_ids)')
          .is('revoked_at', null)
        if (bounds.to) q = q.lte('covering_from', bounds.to)
        if (bounds.from) q = q.gte('covering_until', bounds.from)
        return q
      },
      1000,
      { tiebreak: 'id' },
    )
    const windows: CoverageWindow[] = []
    for (const r of rows) {
      const e = r.employees
      if (!e) continue
      const mine = e.user_id === userId || (Array.isArray(e.linked_user_ids) && e.linked_user_ids.includes(userId))
      if (mine && r.detachment_id) windows.push({ detachmentId: r.detachment_id, from: r.covering_from, until: r.covering_until })
    }
    return { ok: true, windows }
  } catch (error) {
    console.error('[coverage-windows] read failed', { userId, error })
    return { ok: false }
  }
}
