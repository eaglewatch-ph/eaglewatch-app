import 'server-only'
import type { DetDevBlock } from '@/components/reports/ManhoursDeviationView'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { halfMonthPeriodsThrough } from '@/lib/payroll/periods'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { validPeriodParams } from '@/lib/datetime/pht'
import { countedDates, countedThrough, shiftFinished, storeShiftHours, type DutyWindow, type ShiftCell } from '@/lib/deviations/shift-hours'
import { loadShiftCells } from '@/lib/deviations/shift-cells'
import { hasAuthorization } from '@/lib/deviations/home-summary'
import { isServedOn, loadClosedPeriods } from '@/lib/detachments/served-on'
import { UNASSIGNED_SA_KEY, dcHeadingFor } from '@/lib/deviations/sa-label'
import { loadDcHeadings, loadSaBuckets, type SaBucket } from '@/lib/store-groups/sa-buckets'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = any

const UNASSIGNED: SaBucket = { saKey: UNASSIGNED_SA_KEY, saName: 'Unassigned' }

export type DeviationComputation = {
  blocks: DetDevBlock[]
  periods: { id: string; start: string; end: string }[]
  periodStart: string
  periodEnd: string
  /** The last finished day the figures cover (periodEnd or yesterday, whichever is earlier); null = no day has finished. */
  countedThrough: string | null
  /** Closed stores whose IDOF authorizes hours on a counted day they were not served; those hours are left out. */
  closedStoresWithIdofHours: { id: string; name: string }[]
  allDetachments: { id: string; name: string }[]
  /** Set when the canonical SA keys could not be loaded; every store then reads Unassigned. */
  saBucketsError: string | null
}

/**
 * Compute per-detachment authorized-vs-actual manhours for a payroll period.
 * Extracted verbatim from manhour-deviation/page.tsx so the supervisor Home
 * card and the page share one source of truth.
 *
 * Pass `periodStart`/`periodEnd` to pin a specific window (the page's period
 * selector); omit them to use the detachments' current payroll period.
 */
export async function computeDeviationBlocks(
  supabase: SupabaseLike,
  detIds: string[],
  opts: { periodStart?: string; periodEnd?: string } = {},
): Promise<DeviationComputation> {
  const { data: detRows, error: detError } = await (supabase as any)
    .from('detachments').select('id, name, status, end_date, batch_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end')
    .in('id', detIds) as {
      data: (DutyWindow & { id: string; name: string; status: string; end_date: string | null; batch_id: string | null })[] | null
      error: { message: string } | null
    }
  // Thrown, never an empty list: the Dashboard would read it as no site under its hours.
  if (detError) throw new Error(`deviation detachments read failed: ${detError.message}`)
  const detMap = new Map((detRows ?? []).map((d) => [d.id, d]))

  const batchIds = [...new Set((detRows ?? []).map((d) => d.batch_id).filter((x): x is string => !!x))]
  let payrollPeriods: { id: string; start_date: string; end_date: string }[] = []
  const today = getRequestTodayPHT()
  if (batchIds.length) {
    // Started periods only: cut-offs are loaded a year ahead and must not use up the limit.
    const { data: ppData, error: ppError } = await (supabase as any)
      .from('payroll_periods').select('id, start_date, end_date').in('batch_id', batchIds)
      .lte('start_date', today).order('start_date', { ascending: false }).limit(48)
    // Thrown: the half-month fallback below is for no seeded periods, not for a failed read, which would judge the wrong period.
    if (ppError) throw new Error(`deviation payroll periods read failed: ${ppError.message}`)
    const seen = new Set<string>()
    for (const row of (ppData ?? []) as { id: string; start_date: string; end_date: string }[]) {
      const key = `${row.start_date}|${row.end_date}`
      if (seen.has(key)) continue
      seen.add(key)
      payrollPeriods.push(row)
    }
  }
  if (!payrollPeriods.length) payrollPeriods = halfMonthPeriodsThrough(getRequestTodayPHT(), 12)

  const currentPeriod = payrollPeriods.find((p) => p.start_date <= today && p.end_date >= today) ?? payrollPeriods[0]
  const defaultStart = currentPeriod?.start_date ?? today
  const defaultEnd   = currentPeriod?.end_date ?? today
  // URL params: a malformed / reversed / over-wide pair falls back to the default period, as if absent.
  const validPeriod = validPeriodParams(opts.periodStart ?? defaultStart, opts.periodEnd ?? defaultEnd)
  const periodStart = validPeriod?.start ?? defaultStart
  const periodEnd   = validPeriod?.end   ?? defaultEnd
  // Only finished shifts are counted: never today's or a later day's, and yesterday's only once it has ended (shiftFinished).
  const through     = countedThrough(periodStart, periodEnd, today)
  const periods     = payrollPeriods.map((p) => ({ id: p.id, start: p.start_date, end: p.end_date }))

  // Both IDOF reads are paged (fetchAllRows, unique `id` tiebreak) and limited
  // to lines overlapping the period — a bare select stops at PostgREST's
  // 1000-row cap and would silently drop authorization lines as the history
  // grows. (.lte on start_date assumes it is never NULL — true on live, same
  // assumption as the manhour-period snapshot.)
  // The clock is read first, so a shift is never judged finished against duty read before its cut.
  const now = getRequestNow()
  const [idofRows, tempIdofRows, shiftCells, closures, saLoad] = await Promise.all([
    fetchAllRows<Record<string, unknown>>(() =>
      (supabase as any)
        .from('idof_entries')
        .select('*')
        // wide-scope-ok: both callers are supervisor-portal surfaces, max 26 detachments
        .in('detachment_id', detIds).eq('post_type', 'permanent')
        .lte('start_date', periodEnd)
        .or(`end_date.is.null,end_date.gte.${periodStart}`)),
    // Temporary-post IDOF rows (augmentation / temporary reduction) — feeds
    // the SEPARATE dsTempHrs/nsTempHrs figure. Never mixed into dsAuthHrs/
    // nsAuthHrs (owner decision 2026-09-24).
    fetchAllRows<Record<string, unknown>>(() =>
      (supabase as any)
        .from('idof_entries')
        .select('*')
        // wide-scope-ok: both callers are supervisor-portal surfaces, max 26 detachments
        .in('detachment_id', detIds).eq('post_type', 'temporary')
        .lte('start_date', periodEnd)
        .or(`end_date.is.null,end_date.gte.${periodStart}`)),
    through ? loadShiftCells(supabase, detIds, periodStart, through) : Promise.resolve(new Map<string, ShiftCell[]>()),
    // Closed periods of reopened stores, for the "was it served on this day" rule; no read without a candidate.
    loadClosedPeriods(supabase, (detRows ?? []).filter((d) => d.status === 'terminated' && d.end_date).map((d) => d.id)),
    // The canonical SA per detachment for the group rows: ONE SQL rule
    // (store_group_sa_key), the same one the SA / admin loader reads. Without it
    // every row on this page fell into one "Unassigned" bucket.
    loadSaBuckets(supabase, detIds),
  ])

  const saBuckets = saLoad.buckets
  const saBucketsError = saLoad.error

  // A store the SQL key leaves unassigned still reads as its Detachment Commander's site
  // (owner decision 2026-10-06) — a display label below the one SA rule. Skipped when the
  // keys failed to load: every store is then headingless, and a DC heading on some of them
  // would read as if the rest had none. A failed DC read only logs (loadDcHeadings).
  let dcByDet = new Map<string, string>()
  let dcNameById = new Map<string, string>()
  if (!saBucketsError) {
    const unassignedIds = detIds.filter((id) => (saBuckets.get(id) ?? UNASSIGNED).saKey === UNASSIGNED_SA_KEY)
    const dc = await loadDcHeadings(supabase, unassignedIds)
    dcByDet = dc.dcByDet
    dcNameById = dc.dcNameById
  }

  const allDetachments = (detRows ?? []).map((d) => ({ id: d.id, name: d.name }))

  const blocks: DetDevBlock[] = []
  const closedStoresWithIdofHours: { id: string; name: string }[] = []
  const datesWithDow = countedDates(periodStart, through)
  for (const tDetId of detIds) {
    const det = detMap.get(tDetId)
    if (!det) continue
    const ofStore = <T extends { detachment_id?: unknown }>(rows: T[]) => rows.filter((r) => r.detachment_id === tDetId)
    const { hasUnservedAuth, hasRecords, ...hours } = storeShiftHours(
      ofStore(idofRows), ofStore(tempIdofRows), datesWithDow, (date) => isServedOn(det, date, closures),
      (date, shift) => shiftFinished(det, date, shift, now), shiftCells.get(tDetId) ?? [],
    )
    if (det.status === 'terminated') {
      if (hasUnservedAuth) closedStoresWithIdofHours.push({ id: det.id, name: det.name })
      // A closed store with nothing authorized and nothing worked in the counted days, and no shift still to count,
      // is not listed at all.
      if (!hasAuthorization(hours) && !hours.dsActualHrs && !hours.nsActualHrs && !hours.dsPending && !hours.nsPending) continue
    }
    blocks.push({
      id: det.id, name: det.name, ...hours,
      // Supervisors portal only: nothing to compare. The SA / admin loader leaves it unset, so there it is a shortfall.
      noHoursRecorded: hasAuthorization(hours) && !hasRecords,
      ...dcHeadingFor(saBuckets.get(det.id) ?? UNASSIGNED, dcByDet.get(det.id), dcNameById),
    })
  }

  return { blocks, periods, periodStart, periodEnd, countedThrough: through, closedStoresWithIdofHours, allDetachments, saBucketsError }
}
