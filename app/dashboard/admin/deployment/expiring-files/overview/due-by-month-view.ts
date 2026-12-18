// app/dashboard/admin/deployment/expiring-files/overview/due-by-month-view.ts
//
// The per-document view of the "Renewals due by month" calendar: which chip is lit and which documents it sums. Pure (no React, no
// Supabase), so the server page (`?cal=` -> first paint), the client section and the tests all read ONE definition.
import { DOC201_GRID_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { DOC201_FILTER_VIEWS, doc201FilterViewOption, type Doc201FilterView } from '@/lib/doc201/doc-filter-views'

/** The calendar's state is the shared document-chip view (All docs · License · Training cert · clearances · Clinic docs · Neuro · Drug test). */
export type DueByMonthView = Doc201FilterView

/** The calendar exists for the clinic's batch planning (Chest PA's 6-month cycle), so it opens on the clinic documents (the old "Medical
 *  only"), NOT on the shared parser's default of 'all'. */
export const DUE_BY_MONTH_DEFAULT_VIEW: DueByMonthView = 'clinic'

/** `?cal=` -> view. Absent -> clinic; `all` and every other chip id -> that chip; the retired `med` -> clinic; anything else -> clinic.
 *  Deliberately NOT parseDoc201FilterView: that one defaults to 'all'. */
export function parseDueByMonthView(raw: string | undefined | null): DueByMonthView {
  return DOC201_FILTER_VIEWS.find((v) => v.id === raw)?.id ?? DUE_BY_MONTH_DEFAULT_VIEW
}

/** What to write to `?cal=` for a view: null (clear the param) for the default clinic view, else the chip id. */
export function dueByMonthParam(view: DueByMonthView): string | null {
  return view === DUE_BY_MONTH_DEFAULT_VIEW ? null : view
}

/** The documents a view sums. */
export function dueByMonthKeys(view: DueByMonthView): readonly Doc201GridKey[] {
  return doc201FilterViewOption(view).keys ?? DOC201_GRID_KEYS
}

/** The clinic batch worksheet and the calendar (.ics) are CLINIC-only: the worksheet loader drops the licence (clinic-batch-load.ts) so a
 *  License-only pick would print an empty sheet for a positive count, and the .ics route reads the medical cohorts only. They are offered on
 *  the clinic chip and nowhere else (a mixed selection would silently print only its clinic part). */
export function dueByMonthClinicActions(view: DueByMonthView): boolean {
  return view === 'clinic'
}

/** The description line under the title, per view. */
export function dueByMonthDescription(view: DueByMonthView): string {
  // The month counts start today: what already lapsed this month is under Overdue, and a month's link opens exactly that slice.
  const note = 'This month counts only what is still ahead; renewals in review are left out.'
  if (view === 'clinic') return `APE + Chest PA renewals coming due — plan clinic batches ahead. Click a month for the records. ${note}`
  if (view === 'all') return `All 201 documents coming due, by expiry month. Click a month for the records (the security licence has no records list). ${note}`
  const counted = doc201FilterViewOption(view).title.replace(/^Count only /, 'Counting only ')
  return `${counted} — coming due, by expiry month. ${view === 'lesc' ? 'Licence dates live on the employee record, so these counts have no records list.' : 'Click a month for the records.'} ${note}`
}
