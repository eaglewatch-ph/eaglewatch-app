// app/dashboard/admin/deployment/expiring-files/records-query.ts
//
// Single source of truth for the "All records" tab's filter / search / sort,
// shared by the paginated page query and the CSV export loader so the file a
// user downloads always matches what they were looking at.
//
// Reads `v_expiring_document_records` (migration 20260727140000) rather than
// `employee_document_records` + embeds: the tab is SERVER-paginated, and
// PostgREST cannot order parent rows by an embedded to-one column
// (`.order(col, { referencedTable })` reorders the embed and silently no-ops —
// see lib/guard-requests/sort.ts). On the flat view every visible column is
// plainly sortable and ilike-searchable.

import { addDaysPHT, monthBoundsPHT } from '@/lib/datetime/pht'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import type { SortState } from '@/lib/queue-page/sort'
import { DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import { RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'
import { isFullDocSelection, parseDocSelection } from '@/lib/doc201/doc-selection'
import { parseRecordStatusFilter, resolveGuardParam, RECORD_STATUS_OPTIONS } from './filter-params'

/** Columns the caller may select from the view (the export needs far fewer). */
export const RECORDS_SELECT = `id, employee_id, document_type_id, document_number, issue_date, expiry_date,
  file_path, file_name, remarks, pending_renewal_id,
  employee_name, guard_code, employee_status, photo_url, awol_notice_sequence,
  detachment_id, detachment_name, document_type_label, license_expiry_date`

export const RECORDS_EXPORT_SELECT = `id, document_number, issue_date, expiry_date,
  employee_name, guard_code, employee_status, detachment_name, document_type_label`

/**
 * Sortable column id → view column. "Days to expiry" is a pure function of the
 * expiry date, so it shares the `expiry` key rather than being its own sort.
 */
export const SORT_COLUMNS: Record<string, string> = {
  employee: 'employee_name',
  detachment: 'detachment_name',
  type: 'document_type_label',
  number: 'document_number',
  issue: 'issue_date',
  expiry: 'expiry_date',
  status: 'employee_status',
}

export const SORTABLE_RECORD_KEYS = Object.keys(SORT_COLUMNS)

/** The search box covers exactly these columns (mirrored in its placeholder). */
const SEARCH_COLUMNS = ['employee_name', 'guard_code', 'detachment_name', 'document_number'] as const

export type RecordsParams = {
  window?: string
  month?: string
  type?: string
  /** Include-list of document KEYS (`?docs=nbi_clearance,drug_test`). Narrows the rows to those documents, ANDed with `type` (both present = the
   *  intersection). `lesc` means the Security License RECORD rows. Absent, or no usable key, applies nothing. Deliberately NOT `types`: that name
   *  is the per-table document mirror the Overview ranked table and the Missing tab write into their own URL, which must never narrow this list. */
  docs?: string
  /** `0` = leave out records with a renewal in review (`pending_renewal_id` set), as the Overview calendar and backlog counts do. */
  pending?: string
  /** With `month`: only expiries from this date on ("the rest of this month"), because the calendar files an earlier date in the current
   *  month under Overdue. Ignored without a valid `month`. */
  from?: string
  detachment?: string
  /** Legacy "include inactive" flag: with no `estatus` it means every status (see parseRecordStatusFilter). */
  includeInactive?: string
  /** Guard-status include-list (`?estatus=on_duty,reserve`). */
  estatus?: string
  q?: string
  sort?: string
  age?: string
  /** Cross-tab guard filter; `remp` is the legacy alias (see filter-params.ts). */
  guard?: string
  remp?: string
  /** Hard / soft copy status (CopyFilter). NOT a view column: see records-copy.ts for how it narrows the rows. */
  copy?: string
}

/**
 * Apply every filter the tab exposes. `today` is passed in (not derived) so the
 * page and the export computing it once each stay on the same PHT day.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyRecordFilters(q: any, sp: RecordsParams, today: string): any {
  // A resignation letter's date is the last working day, not an expiry: it never shows in this list (#2607).
  q = q.neq('document_type_key', RESIGNATION_LETTER_DOC_KEY)
  // A calendar-month filter (from the Overview due-by-month calendar) is a
  // more specific statement of the same dimension as `window` — when both are
  // present, month wins and the window filter is skipped entirely.
  const month = sp.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month) ? sp.month : null
  if (month) {
    const { from, to } = monthBoundsPHT(month)
    // "Rest of the month": the calendar counts a date earlier in the CURRENT month as Overdue, so its link starts at today.
    const lowerBound = sp.from && /^\d{4}-\d{2}-\d{2}$/.test(sp.from) && sp.from > from ? sp.from : from
    q = q.gte('expiry_date', lowerBound).lt('expiry_date', to)
  } else {
    const win = sp.window ?? 'expiring'
    // The view is already scoped to `expiry_date IS NOT NULL`: undated documents are never listed here (the Overview Outstanding hard copies view lists them from the projection).
    if (win === 'expired') q = q.lt('expiry_date', today)
    // Not yet expired (expiry today still counts, like the copy projection's is_expired): the Overview "Hard copies outstanding" drill-down.
    else if (win === 'current') q = q.gte('expiry_date', today)
    else if (win === 'expiring') q = q.lte('expiry_date', addDaysPHT(today, 90))
    else if (['7', '14', '30', '60', '90'].includes(win)) {
      q = q.gte('expiry_date', today).lte('expiry_date', addDaysPHT(today, Number(win)))
    }
    // 'all' → no expiry bound
  }

  // "Lapsed age" chips — how long a document has been expired. Composes with
  // (narrows) whatever window/month filter is already applied above, rather
  // than replacing it: an age chip is always an expired-only statement, so it
  // naturally tightens any window (including 'all').
  if (sp.age === 'lt1y') {
    q = q.gte('expiry_date', addDaysPHT(today, -365)).lt('expiry_date', today)
  } else if (sp.age === '1to3y') {
    q = q.gte('expiry_date', addDaysPHT(today, -1095)).lt('expiry_date', addDaysPHT(today, -365))
  } else if (sp.age === 'gt3y') {
    q = q.lt('expiry_date', addDaysPHT(today, -1095))
  }
  // Any other value (unknown/absent) applies nothing.

  if (sp.type) q = q.eq('document_type_id', sp.type)
  // Document include-list. The view's own `document_type_key` is the column (no id lookup needed); the licence's record rows carry the
  // key 'security_license', not the grid's 'lesc'. A full selection or junk is "no filter".
  if (sp.docs) {
    const sel = parseDocSelection(sp.docs)
    if (!isFullDocSelection(sel)) {
      q = q.in('document_type_key', sel.keys.map((k) => (k === DOC201_LESC_KEY ? 'security_license' : k)))
    }
  }
  if (sp.pending === '0') q = q.is('pending_renewal_id', null)
  if (sp.detachment) q = q.eq('detachment_id', sp.detachment)
  // Cross-tab guard filter. Validated in filter-params so a mangled deep link
  // shows everything rather than silently matching nothing.
  const guardId = resolveGuardParam(sp)
  if (guardId) q = q.eq('employee_id', guardId)
  // Guard status: an explicit pick (or the legacy include-inactive flag = every status) keeps those statuses; neither = the default population.
  // Every status picked is no filter at all, so a guard row with an unexpected status is never dropped by the list.
  const statuses = parseRecordStatusFilter(sp)
  if (!statuses) q = q.not('employee_status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
  else if (statuses.length < RECORD_STATUS_OPTIONS.length) q = q.in('employee_status', statuses)

  // Multi-token search: each token must match SOMEWHERE (AND across tokens,
  // OR across columns), so "cruz nbi" and "nbi cruz" behave the same. Tokens
  // are already %/_-escaped by tokenizeEmployeeSearch.
  for (const t of tokenizeEmployeeSearch(sp.q ?? '')) {
    q = q.or(SEARCH_COLUMNS.map((c) => `${c}.ilike.%${t}%`).join(','))
  }
  return q
}

/**
 * Apply the column sort. `expiry_date` ascending stays the default (and the
 * tiebreaker for every other key), and `id` is appended as the unique
 * tiebreak that keeps `.range()` paging from silently dropping/repeating rows
 * across pages when the sort column has duplicates.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyRecordSort(q: any, sort: SortState): any {
  const col = sort ? SORT_COLUMNS[sort.key] : undefined
  if (!col) return q.order('expiry_date', { ascending: true }).order('id', { ascending: true })
  const ascending = sort!.dir === 'asc'
  if (col === 'expiry_date') return q.order('expiry_date', { ascending }).order('id', { ascending: true })
  return q
    .order(col, { ascending, nullsFirst: false })
    .order('expiry_date', { ascending: true })
    .order('id', { ascending: true })
}
