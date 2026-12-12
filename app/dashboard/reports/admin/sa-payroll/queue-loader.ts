// app/dashboard/reports/admin/sa-payroll/queue-loader.ts
//
// Server-side reads for the SA Payroll Approval queue. Shared by page.tsx (one
// paginated slice per section) and export-actions.ts (every matching row), so
// the CSV can never describe a different set than the table above it.

import { readFailed } from '@/lib/sa-payroll/read-failed'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  applySaPayrollFilter,
  applySaPayrollSort,
  type SaPayrollFilter,
} from '@/lib/sa-payroll/queue'
import type { SaPayrollRow } from './queue-config'

/** Every column the queue renders. Kept in one place so the paginated read and
 *  the export read can't drift apart. */
export const VIEW_COLUMNS =
  'id, sa_id, sa_name, sa_guard_code, payroll_period_id, period_code, period_start, period_end, period_deadline, queue_status, total_mcdo_hours, total_operation_hours, total_admin_hours, total_hours, submitted_at, reviewed_at, reviewer_id, reviewer_notes'

export const VIEW = 'v_sa_payroll_dmc_rows'

type RawRow = Omit<SaPayrollRow, 'reviewer_name'>

/** Numeric columns arrive from PostgREST as strings (Postgres `numeric`), which
 *  would sort and format as text on the client. */
function normalizeRow(raw: Record<string, unknown>, reviewerNames: Record<string, string>): SaPayrollRow {
  const r = raw as unknown as RawRow
  return {
    ...r,
    total_mcdo_hours: Number(r.total_mcdo_hours ?? 0),
    total_operation_hours: Number(r.total_operation_hours ?? 0),
    total_admin_hours: Number(r.total_admin_hours ?? 0),
    total_hours: Number(r.total_hours ?? 0),
    reviewer_name: r.reviewer_id ? (reviewerNames[r.reviewer_id] ?? null) : null,
  }
}

/**
 * Resolve reviewer display names for the ids actually on screen. Bounded by the
 * page size (or the export's row set), and deliberately a separate query rather
 * than a view join: `profiles` RLS is narrower than the DMC view's, so folding
 * it into the view would drop rows for some readers instead of just the name.
 */
export async function loadReviewerNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  ids: string[],
): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return {}
  const { data } = await supabase
    .from('profiles')
    .select('id, full_name, first_name, last_name, email')
    .in('id', unique)
  const out: Record<string, string> = {}
  for (const p of data ?? []) {
    out[p.id] =
      (p.full_name ?? '').trim() ||
      [p.first_name, p.last_name].filter(Boolean).join(' ').trim() ||
      p.email ||
      'Reviewer'
  }
  return out
}

/**
 * One section's page of rows + the filtered total for that section. The count
 * carries the SAME filters as the rows, so the section header and the pagination
 * footer describe the filtered set rather than the whole table.
 */
export async function loadSectionPage(input: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  section: string
  filter: SaPayrollFilter
  sort: { key: string; dir: 'asc' | 'desc' } | null
  today: string
  page: number
  perPage: number
}): Promise<{ rows: RawRow[]; totalRows: number; failed: boolean }> {
  const from = (input.page - 1) * input.perPage
  const to = from + input.perPage - 1

  let q = input.supabase.from(VIEW).select(VIEW_COLUMNS, { count: 'exact' }).eq('queue_status', input.section)
  q = applySaPayrollFilter(q, input.filter, input.today)
  q = applySaPayrollSort(q, input.sort)

  const res = await q.range(from, to)
  // A failed read (error, or status 0 = never reached the server) is unknown, never an empty section: `failed` makes the
  // section say so instead of showing its "nothing here" hero.
  if (readFailed(res)) {
    console.warn('[sa-payroll] queue read failed', { section: input.section, code: res.error?.code, status: res.status, error: res.error })
    return { rows: [], totalRows: 0, failed: true }
  }
  return { rows: (res.data ?? []) as RawRow[], totalRows: res.count ?? 0, failed: false }
}

/** Attach reviewer names + numeric coercion to a batch of raw rows. */
export async function hydrateRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  raws: RawRow[],
): Promise<SaPayrollRow[]> {
  const names = await loadReviewerNames(
    supabase,
    raws.map((r) => r.reviewer_id).filter((x): x is string => !!x),
  )
  return raws.map((r) => normalizeRow(r as unknown as Record<string, unknown>, names))
}

/**
 * Every row matching the current filters, across all four sections — the CSV
 * export set. `fetchAllRows` pages past PostgREST's 1000-row response ceiling
 * and appends `id` as a unique tiebreak, without which the period_start sort
 * (every SA in a period ties) would make pages overlap: some rows twice, others
 * never, with a total that still looks right.
 */
export async function loadAllForExport(input: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  filter: SaPayrollFilter
  sort: { key: string; dir: 'asc' | 'desc' } | null
  today: string
}): Promise<SaPayrollRow[]> {
  const raws = await fetchAllRows<RawRow>(() => {
    let q = input.supabase.from(VIEW).select(VIEW_COLUMNS)
    q = applySaPayrollFilter(q, input.filter, input.today)
    return applySaPayrollSort(q, input.sort)
  })
  return hydrateRows(input.supabase, raws)
}
