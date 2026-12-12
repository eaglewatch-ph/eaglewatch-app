// Daily fill-rate readers for the detachment detail page.
//
// `required` is derived from the count ledger (the IDOF ledger, or the saved ds_count/ns_count for an active store
// no permanent IDOF covers) via the shared authorizedGdsForDate helpers (DS + NS combined). `actual` is the count
// of dtr_entries rows for the detachment on that date with status =
// 'present' (the only "on duty" value in the live data; undertime is
// flagged in is_undertime but the guard was still there, so counts).
//
// Schema notes for next reader:
//   - dtr_entries.work_date (NOT `date`)
//   - dtr_entries.status enum is essentially {present, day_off};
//     undertime/late are flag columns, not status values
//   - idof_entries overlap with the year via
//       start_date <= year_end AND (end_date IS NULL OR end_date >= year_start)

import { createClient } from '@/lib/supabase/server'
import { authorizedGdsForDateWithTemp, countLedgerForStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { IdofEntry } from '@/types/master-lists'

export type FillRateRow = { dateIso: string; required: number; actual: number }

type StoreCounts = { ds_count: number | null; ns_count: number | null; status: string; start_date: string | null }
/** The store's saved counts + status, and whether a PERMANENT IDOF (any dates) covers it. Throws on a failed read. */
async function readStoreCoverage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string,
): Promise<{ store: StoreCounts | null; covered: boolean }> {
  const [{ data, error }, coverage] = await Promise.all([
    supabase.from('detachments').select('ds_count, ns_count, status, start_date').eq('id', detachmentId).maybeSingle(),
    loadPermanentCoverage(supabase, [detachmentId]),
  ])
  if (error) throw new Error(error.message)
  return { store: (data as StoreCounts | null) ?? null, covered: coverage.has(detachmentId) }
}

export async function listDetachmentFillRateForYear(
  detachmentId: string,
  year: number,
): Promise<FillRateRow[]> {
  const supabase = await createClient()
  const first = `${year}-01-01`
  const last  = `${year}-12-31`

  // Fetch the two independent inputs in parallel.
  const [idofsRes, presentRows, { store, covered }] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('idof_entries')
      .select('*')
      .eq('detachment_id', detachmentId)
      .lte('start_date', last)
      .or(`end_date.is.null,end_date.gte.${first}`),
    // Page through ALL present-status cells — PostgREST caps any single
    // request at 1000 rows, so the old .limit(20000) silently truncated a
    // busy detachment's year and undercounted the daily fill-rate `actual`.
    // (.order('id') gives offset paging a stable total order.)
    fetchAllRows<{ work_date: string }>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('dtr_entries')
        .select('work_date')
        .eq('detachment_id', detachmentId)
        .gte('work_date', first)
        .lte('work_date', last)
        .eq('status', 'present')
        .order('id', { ascending: true })),
    // (b) the IDOF read above is filtered to the year, so "is the store covered" is the date-free permanent read.
    readStoreCoverage(supabase, detachmentId),
  ])

  if (idofsRes.error) throw new Error(idofsRes.error.message)
  const yearIdofs = (idofsRes.data ?? []) as IdofEntry[]
  const idofs = store
    ? countLedgerForStore(yearIdofs, { id: detachmentId, ds_count: store.ds_count, ns_count: store.ns_count, status: store.status, start_date: store.start_date }, covered)
    : yearIdofs
  const presentCountByDate = new Map<string, number>()
  for (const row of presentRows) {
    presentCountByDate.set(row.work_date, (presentCountByDate.get(row.work_date) ?? 0) + 1)
  }

  // Skip future-dated cells so the tail of the current year isn't red.
  const today = getRequestTodayPHT()
  const rows: FillRateRow[] = []
  for (let m = 0; m < 12; m++) {
    const lastDay = new Date(Date.UTC(year, m + 1, 0)).getUTCDate()
    for (let d = 1; d <= lastDay; d++) {
      const mm = String(m + 1).padStart(2, '0')
      const dd = String(d).padStart(2, '0')
      const iso = `${year}-${mm}-${dd}`
      if (iso > today) continue
      // Effective requirement (permanent + temporary, clamped jointly) — the
      // same figure as the Detachment health "Present today" KPI that links
      // here, so an approved augmentation raises the bar and a temporary
      // reduction lowers it (owner decision 2026-09-24).
      const requiredDS = authorizedGdsForDateWithTemp(idofs, iso, 'day').effective
      const requiredNS = authorizedGdsForDateWithTemp(idofs, iso, 'night').effective
      const required = requiredDS + requiredNS
      const actual = presentCountByDate.get(iso) ?? 0
      rows.push({ dateIso: iso, required, actual })
    }
  }
  return rows
}

/** Which of `years` hold ANY fill-rate data: an IDOF line overlapping the year, or a 'present' attendance row in it.
 *  Two existence probes per year (limit 1) — cheap next to the year-long scan. A failed probe counts as "has data"
 *  (fail open: never hide a year because a read errored) and is logged. */
export async function listFillRateYearsWithData(detachmentId: string, years: number[]): Promise<Set<number>> {
  const supabase = await createClient()
  // A saved-count rule has no end date: an ACTIVE store no permanent IDOF covers, with a saved count, has a requirement in
  // every year from its start_date's year on (NULL = every year), so those candidate years offer data. Earlier years go
  // through the per-year probes. A failed read falls through to the per-year probes for all years.
  const admitted = new Set<number>()
  try {
    const { store, covered } = await readStoreCoverage(supabase, detachmentId)
    if (store && !covered && (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(store.status) && Number(store.ds_count ?? 0) + Number(store.ns_count ?? 0) > 0) {
      const startYear = store.start_date ? Number(store.start_date.slice(0, 4)) : null
      for (const y of years) if (startYear == null || y >= startYear) admitted.add(y)
    }
  } catch (error) {
    console.error('[detachment fill-rate] store read failed — using the per-year probe', { detachmentId, error })
  }
  const flags = await Promise.all(years.map(async (year) => {
    if (admitted.has(year)) return true
    const first = `${year}-01-01`
    const last = `${year}-12-31`
    const [idof, dtr] = await Promise.all([
      supabase.from('idof_entries').select('id').eq('detachment_id', detachmentId)
        .lte('start_date', last).or(`end_date.is.null,end_date.gte.${first}`).limit(1),
      supabase.from('dtr_entries').select('work_date').eq('detachment_id', detachmentId)
        .gte('work_date', first).lte('work_date', last).eq('status', 'present').limit(1),
    ])
    const error = idof.error ?? dtr.error
    if (error) {
      console.error('[detachment fill-rate] year probe failed — keeping the year visible', { detachmentId, year, error })
      return true
    }
    return (idof.data?.length ?? 0) > 0 || (dtr.data?.length ?? 0) > 0
  }))
  return new Set(years.filter((_, i) => flags[i]))
}
