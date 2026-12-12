import 'server-only'
import type { DetDevBlock } from '@/components/reports/ManhoursDeviationView'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { halfMonthPeriodsThrough } from '@/lib/payroll/periods'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { eachDayPHT, validPeriodParams } from '@/lib/datetime/pht'
import { UNASSIGNED_SA_KEY, dcHeadingFor } from '@/lib/deviations/sa-label'
import { loadDcHeadings, loadSaBuckets, type SaBucket } from '@/lib/store-groups/sa-buckets'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = any

const UNASSIGNED: SaBucket = { saKey: UNASSIGNED_SA_KEY, saName: 'Unassigned' }

// Helpers extracted verbatim from manhour-deviation/page.tsx

const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

export type DeviationComputation = {
  blocks: DetDevBlock[]
  periods: { id: string; start: string; end: string }[]
  periodStart: string
  periodEnd: string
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
  const { data: detRows } = await (supabase as any)
    .from('detachments').select('id, name, batch_id').in('id', detIds) as {
      data: { id: string; name: string; batch_id: string | null }[] | null
    }
  const detMap = new Map((detRows ?? []).map((d) => [d.id, d]))

  const batchIds = [...new Set((detRows ?? []).map((d) => d.batch_id).filter((x): x is string => !!x))]
  let payrollPeriods: { id: string; start_date: string; end_date: string }[] = []
  if (batchIds.length) {
    const { data: ppData } = await (supabase as any)
      .from('payroll_periods').select('id, start_date, end_date').in('batch_id', batchIds)
      .order('start_date', { ascending: false }).limit(48)
    const seen = new Set<string>()
    for (const row of (ppData ?? []) as { id: string; start_date: string; end_date: string }[]) {
      const key = `${row.start_date}|${row.end_date}`
      if (seen.has(key)) continue
      seen.add(key)
      payrollPeriods.push(row)
    }
  }
  if (!payrollPeriods.length) payrollPeriods = halfMonthPeriodsThrough(getRequestTodayPHT(), 12)

  const today = getRequestTodayPHT()
  const currentPeriod = payrollPeriods.find((p) => p.start_date <= today && p.end_date >= today) ?? payrollPeriods[0]
  const defaultStart = currentPeriod?.start_date ?? today
  const defaultEnd   = currentPeriod?.end_date ?? today
  // URL params: a malformed / reversed / over-wide pair falls back to the default period, as if absent.
  const validPeriod = validPeriodParams(opts.periodStart ?? defaultStart, opts.periodEnd ?? defaultEnd)
  const periodStart = validPeriod?.start ?? defaultStart
  const periodEnd   = validPeriod?.end   ?? defaultEnd
  const dates       = eachDayPHT(periodStart, periodEnd)
  const periods     = payrollPeriods.map((p) => ({ id: p.id, start: p.start_date, end: p.end_date }))

  // Both IDOF reads are paged (fetchAllRows, unique `id` tiebreak) and limited
  // to lines overlapping the period — a bare select stops at PostgREST's
  // 1000-row cap and would silently drop authorization lines as the history
  // grows. (.lte on start_date assumes it is never NULL — true on live, same
  // assumption as the manhour-period snapshot.)
  const [idofRows, tempIdofRows, dtrRows, saLoad] = await Promise.all([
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
    // Page through ALL rows — PostgREST caps any single request at 1000, so the
    // old .limit(5000) silently truncated a long-period / many-detachment set.
    // (.order('id') gives offset paging a stable total order.)
    fetchAllRows<{ detachment_id: string; work_date: string; hours_rendered: number | null; shift: string | null }>(() =>
      (supabase as any)
        .from('dtr_entries')
        .select('detachment_id, work_date, hours_rendered, shift')
        // wide-scope-ok: both callers are supervisor-portal surfaces, max 26 detachments
        .in('detachment_id', detIds)
        .gte('work_date', periodStart).lte('work_date', periodEnd)
        .order('id', { ascending: true })),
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
  for (const tDetId of detIds) {
    const det = detMap.get(tDetId)
    if (!det) continue
    let dsAuthHrs = 0, nsAuthHrs = 0, dsActualHrs = 0, nsActualHrs = 0
    let dsTempHrs = 0, nsTempHrs = 0
    for (const date of dates) {
      const dow = new Date(date + 'T12:00:00Z').getUTCDay()
      const dsKey = DS_DOW_KEYS[dow]
      const nsKey = NS_DOW_KEYS[dow]
      // Weight each IDOF row by its own hours_per_day (not hardcoded × 8) —
      // otherwise 12-hour-shift authorizations under-report by a third.
      let dsHrsForDate = 0, nsHrsForDate = 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of (idofRows ?? []) as any[]) {
        if (r.detachment_id !== tDetId) continue
        if (r.start_date && date < r.start_date) continue
        if (r.end_date   && date > r.end_date) continue
        const sign = r.request_type === 'increase' ? 1 : -1
        const hpd  = Number(r.hours_per_day ?? 8)
        dsHrsForDate += sign * Number(r[dsKey] ?? 0) * hpd
        nsHrsForDate += sign * Number(r[nsKey] ?? 0) * hpd
      }
      // Signed TEMPORARY (augmentation / temporary-reduction) hours for this
      // date, same weighting. Kept separate from dsHrsForDate/nsHrsForDate —
      // never folded into billed (owner decision 2026-09-24).
      let dsTempForDate = 0, nsTempForDate = 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of (tempIdofRows ?? []) as any[]) {
        if (r.detachment_id !== tDetId) continue
        if (r.start_date && date < r.start_date) continue
        if (r.end_date   && date > r.end_date) continue
        const sign = r.request_type === 'increase' ? 1 : -1
        const hpd  = Number(r.hours_per_day ?? 8)
        dsTempForDate += sign * Number(r[dsKey] ?? 0) * hpd
        nsTempForDate += sign * Number(r[nsKey] ?? 0) * hpd
      }
      dsAuthHrs += Math.max(0, dsHrsForDate)
      nsAuthHrs += Math.max(0, nsHrsForDate)
      // Per shift per date: clamp(perm+temp,0) − clamp(perm,0) — a temporary
      // reduction can never push effective authorization below zero. Mirrors
      // computeTemporaryHoursByShift in lib/manhour/period-snapshot-pure.ts.
      dsTempHrs += Math.max(0, dsHrsForDate + dsTempForDate) - Math.max(0, dsHrsForDate)
      nsTempHrs += Math.max(0, nsHrsForDate + nsTempForDate) - Math.max(0, nsHrsForDate)
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const e of (dtrRows ?? []) as any[]) {
      if (e.detachment_id !== tDetId) continue
      const hrs = e.hours_rendered ?? 0
      const sh  = (e.shift ?? '').toLowerCase()
      if (sh === 'day' || sh === 'ds') dsActualHrs += hrs
      else if (sh === 'night' || sh === 'ns') nsActualHrs += hrs
    }
    blocks.push({
      id: det.id, name: det.name, dsAuthHrs, dsActualHrs, nsAuthHrs, nsActualHrs,
      dsTempHrs: Math.round(dsTempHrs * 10) / 10,
      nsTempHrs: Math.round(nsTempHrs * 10) / 10,
      ...dcHeadingFor(saBuckets.get(det.id) ?? UNASSIGNED, dcByDet.get(det.id), dcNameById),
    })
  }

  return { blocks, periods, periodStart, periodEnd, allDetachments, saBucketsError }
}
