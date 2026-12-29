import type { SupabaseClient } from '@supabase/supabase-js'
import type { DetDevBlock } from '@/components/reports/ManhoursDeviationView'
import {
  authorizedGdsForDate,
  collectDriftingStores,
  driftSummary,
  fmtHrs,
  type DriftingStore,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { isDriftEligible } from '@/lib/detachments/drift'
import { addDaysPHT, validPeriodParams } from '@/lib/datetime/pht'
import { DS_DOW_KEYS, NS_DOW_KEYS, countedDates, countedThrough, storeShiftHours, type DutyRow } from '@/lib/deviations/shift-hours'
import { hasAuthorization } from '@/lib/deviations/home-summary'
import { isServedOn, loadClosedPeriods } from '@/lib/detachments/served-on'
import { halfMonthPeriodsThrough } from '@/lib/payroll/periods'
import type { IdofEntry } from '@/types/master-lists'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { UNASSIGNED_SA_KEY, dcHeadingFor } from '@/lib/deviations/sa-label'
import { loadDcHeadings, loadSaBuckets, type SaBucket } from '@/lib/store-groups/sa-buckets'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { ScopeReadError } from '@/lib/export/scope-read'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any

export type ManhourDeviationLoadParams = {
  supabase: SupabaseClient
  userId: string
  /** The ADMIN TIER only (isAdminRole): the sole viewers who read every site's rows. A supervisor is NOT admin here. */
  isAdmin: boolean
  isSA: boolean
  // null = all clients (covers every detachment the user can see across all clients)
  clientName: string | null
  // Optional URL-bound filters
  detFilter?: string
  periodStart?: string
  periodEnd?: string
  // Default period if periodStart/End not provided.
  //   'last30'          → last 30 days (McDo + admin-all default)
  //   'currentPayroll'  → the payroll period currently in-flight (Planet Sports default)
  defaultPeriodMode?: 'last30' | 'currentPayroll'
  /** The viewer's head client ids (getHeadClientIds()). When the resolved client is among them, an SA
   *  viewer's own-assignment filter is skipped (the load is already client-scoped). Omitted / [] = unchanged. */
  headClientIds?: string[]
  /** Hours-only load for the dashboard anomaly rule: the authorized / temporary / actual hours of each block are
   *  identical to the full load, but the SA buckets, DC headings, duty-window drift, headcounts, daily hours and the
   *  per-shift breakdown (dsGap / nsGap) are NOT computed (blocks carry neutral values for them, driftingStores is empty),
   *  actual hours come from compute_dtr_shift_sums instead of the raw duty rows, and idof_entries is read once with
   *  only the columns the hours math uses, restricted to rows overlapping the period. Never set by a page. */
  lean?: boolean
}

export type ManhourDeviationLoadResult = {
  blocks: DetDevBlock[]
  periods: { id: string; start: string; end: string }[]
  periodStart: string
  periodEnd: string
  /** The last finished day the figures cover (periodEnd or yesterday, whichever is earlier); null = no day has finished. */
  countedThrough: string | null
  /** Closed stores whose IDOF authorizes hours on a counted day they were not served; those hours are left out. */
  closedStoresWithIdofHours: { id: string; name: string }[]
  allDetachments: { id: string; name: string }[]
  /** All drifting store-shifts for the period's detachments — precomputed in
   *  the loader (0 extra queries) so the UI bundle can render a Resolve button
   *  without re-fetching IDOFs. One entry per (detachment, shift) that drifts. */
  driftingStores: DriftingStore[]
  /** Set when the canonical SA keys could not be read (RPC error). The stores
   *  are still listed with their hours, just without SA headings — the view says so. */
  saBucketsError: string | null
}

const UNASSIGNED: SaBucket = { saKey: UNASSIGNED_SA_KEY, saName: 'Unassigned' }

// The idof_entries columns the hours math reads (lean load): the post-type split, the ledger sign + effective window,
// the line's hours_per_day and the 14 weekday counts.
const LEAN_IDOF_COLUMNS =
  'detachment_id, post_type, request_type, start_date, end_date, hours_per_day, ' +
  DS_DOW_KEYS.join(', ') + ', ' + NS_DOW_KEYS.join(', ')

type DetRow = {
  id: string
  name: string
  status: string
  end_date: string | null
  batch_id: string | null
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
  shift_cutoff_time: string | null
}

export async function loadManhourDeviationData(p: ManhourDeviationLoadParams): Promise<ManhourDeviationLoadResult> {
  const supabase = p.supabase as AnySupabase
  const mode = p.defaultPeriodMode ?? 'last30'

  // 1) Resolve detachment universe — scoped by client if requested, otherwise all
  let resolvedClientId: string | null = null
  let detachmentsQuery = supabase
    .from('detachments')
    .select('id, name, status, end_date, batch_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
    .order('name')

  if (p.clientName) {
    const { data: clientRow } = await supabase.from('clients').select('id').eq('name', p.clientName).single()
    const clientId = (clientRow as { id: string } | null)?.id
    if (!clientId) {
      return {
        blocks: [],
        periods: halfMonthPeriodsThrough(getRequestTodayPHT(), 12).map((pp) => ({ id: pp.id, start: pp.start_date, end: pp.end_date })),
        periodStart: getRequestTodayPHT(),
        periodEnd: getRequestTodayPHT(),
        countedThrough: null,
        closedStoresWithIdofHours: [],
        allDetachments: [],
        driftingStores: [],
        saBucketsError: null,
      }
    }
    resolvedClientId = clientId
    detachmentsQuery = detachmentsQuery.eq('client_id', clientId)
  }

  const { data: detachmentsData } = await detachmentsQuery
  const allDets: DetRow[] = (detachmentsData ?? []) as DetRow[]

  // 2) Own-stores scoping for everyone who is not in the admin tier (`isAdmin` is the ADMIN TIER only) and not a head SA of
  // this client. Row-scoped RLS (dtr_entries, read by compute_dtr_shift_sums as the viewer) returns such a viewer only the
  // rows of their own sites, so listing the whole client would show other stores with false zero hours. An SA: their own
  // assignments; a supervisor with no SA role: their own detachment_supervisors stores (every position).
  let visibleDets = allDets
  const headOfThisClient = !!resolvedClientId && (p.headClientIds ?? []).includes(resolvedClientId)
  if (!p.isAdmin && !headOfThisClient) {
    // primary OR linked login (multi-account) via employeeForUser: the primary row wins, a lone alias is used, an ambiguous pair
    // is no row. No employee row → no detachments, never the whole client (fails closed, as getAccessibleDetachmentIds does).
    // A FAILED read is thrown, not read as "no stores" (the report would look empty).
    const { row: emp, error: empErr } = await employeeForUser<{ id: string }>(supabase, p.userId, 'id', p.isSA ? { types: ['sa'] } : {})
    if (empErr) throw new ScopeReadError('viewer employee lookup', empErr.message)
    const ids = new Set<string>()
    if (emp?.id) {
      const { data: asgn, error: asgnErr } = await supabase
        .from('detachment_supervisors').select('detachment_id').eq('employee_id', emp.id)
      if (asgnErr) throw new ScopeReadError('viewer store assignments', asgnErr.message)
      for (const r of (asgn ?? []) as { detachment_id: string }[]) ids.add(r.detachment_id)
    }
    visibleDets = allDets.filter((d) => ids.has(d.id))
  }
  if (p.detFilter) visibleDets = visibleDets.filter((d) => d.id === p.detFilter)

  // 3) Payroll period options (for the period chips). Pull all distinct
  // (start_date, end_date) tuples across all batches the visible detachments belong to.
  const batchIds = [...new Set(allDets.map((d) => d.batch_id).filter((x): x is string => !!x))]
  let payrollPeriods: { id: string; start_date: string; end_date: string }[] = []
  if (batchIds.length) {
    const { data: ppData } = await supabase
      .from('payroll_periods').select('id, start_date, end_date').in('batch_id', batchIds)
      .order('start_date', { ascending: false }).limit(96)
    const seen = new Set<string>()
    for (const row of (ppData ?? []) as { id: string; start_date: string; end_date: string }[]) {
      const key = `${row.start_date}|${row.end_date}`
      if (seen.has(key)) continue
      seen.add(key)
      payrollPeriods.push(row)
    }
  }
  if (!payrollPeriods.length) payrollPeriods = halfMonthPeriodsThrough(getRequestTodayPHT(), 12)

  // 4) Default period — mode-dependent, callable can still override.
  // 'last7' is the new default: faster first paint with a recent-week view.
  // Users can widen to 30d / 90d / custom via the period chips in the UI.
  const today = getRequestTodayPHT()
  let defaultStart: string, defaultEnd: string
  if (mode === 'currentPayroll') {
    const current = payrollPeriods.find((pp) => pp.start_date <= today && pp.end_date >= today) ?? payrollPeriods[0]
    defaultStart = current?.start_date ?? today
    defaultEnd   = current?.end_date   ?? today
  } else {
    defaultStart = addDaysPHT(today, -(mode === 'last30' ? 7 : 30))
    defaultEnd   = today
  }
  // URL params: a malformed / reversed / over-wide pair falls back to the default period, as if absent.
  const validPeriod = validPeriodParams(p.periodStart ?? defaultStart, p.periodEnd ?? defaultEnd)
  const periodStart = validPeriod?.start ?? defaultStart
  const periodEnd   = validPeriod?.end   ?? defaultEnd
  // Only finished days are counted: today's shifts are still running and later ones have not started.
  const through     = countedThrough(periodStart, periodEnd, today)
  const visibleIds  = visibleDets.map((d) => d.id)

  const periods = payrollPeriods.map((pp) => ({ id: pp.id, start: pp.start_date, end: pp.end_date }))

  // 5) Compute per-detachment authorized + actual hours
  const blocks: DetDevBlock[] = []
  const closedStoresWithIdofHours: { id: string; name: string }[] = []
  let driftingStores: DriftingStore[] = []
  let saBuckets = new Map<string, SaBucket>()
  let saBucketsError: string | null = null
  let dcNameById = new Map<string, string>()
  let dcByDetachment = new Map<string, string>()
  if (visibleIds.length) {
    // `visibleIds` is the whole client for an unfiltered admin view — 223 for
    // McDonald's — which is far past the URL length where Vercel truncates the
    // query string and the `.in()` filter silently answers on a partial list.
    //
    // This used to be worked around by dropping the IN filter entirely above a
    // 100-id threshold and post-filtering in JS. That swapped one silent
    // truncation for another: an unfiltered `select('*')` is still subject to
    // PostgREST's 1000-row-per-response cap, so the moment `idof_entries`
    // crosses 1000 rows (550 today) the admin view would start quietly losing
    // stores again — the same "every detachment shows 0 hours" symptom, just
    // later and harder to spot. It also transferred every client's rows to
    // render one client's page.
    //
    // `selectAllInChunks` fixes both caps properly: batch the filter at 50 and
    // page inside each batch, so the result is correct at any scope size.
    // Lean: ONE idof_entries read (both post types, narrow columns, rows overlapping the period — the date loop in
    // storeShiftHours skips every other row anyway), split back into the two lists in id order. Unfiltered by detachment only when every
    // detachment of the system is visible (chunked by detachment otherwise, as the full load always is).
    const leanIdof = async (): Promise<{ detachment_id: string; post_type: string }[]> => {
      if (!p.lean) return []
      const build = () =>
        supabase.from('idof_entries').select(LEAN_IDOF_COLUMNS)
          .in('post_type', ['permanent', 'temporary'])
          .or(`start_date.is.null,start_date.lte.${periodEnd}`)
          .or(`end_date.is.null,end_date.gte.${periodStart}`)
      const everyDetachment = !p.clientName && !p.detFilter && visibleIds.length === allDets.length
      return everyDetachment
        ? fetchAllRows<{ detachment_id: string; post_type: string }>(() => build())
        : selectAllInChunks<{ detachment_id: string; post_type: string }>(visibleIds, (chunk) => build().in('detachment_id', chunk))
    }
    const leanRows = leanIdof()
    // Actual hours. Full load: the raw duty rows of the counted days, one source for both the actuals and the per-shift
    // breakdown (chunked and paged). Lean: the server-side sums only, since it computes no breakdown.
    type DtrSumRow = { detachment_id: string; ds_actual_hrs: number; ns_actual_hrs: number }
    const dutyRead = async (): Promise<(DutyRow & { detachment_id: string })[]> => {
      if (p.lean || !through) return []
      return selectAllInChunks<DutyRow & { detachment_id: string }>(visibleIds, (chunk) =>
        supabase.from('dtr_entries').select('id, detachment_id, work_date, shift, status, time_in, time_out, hours_rendered')
          .in('detachment_id', chunk)
          .gte('work_date', periodStart).lte('work_date', through))
    }
    // compute_dtr_shift_sums aggregates server-side into one row per detachment; its body is POSTed, so no URL-length
    // issue with the detachment array. A failed call is thrown, not read as zero hours.
    const sumRead = async (): Promise<DtrSumRow[]> => {
      if (!p.lean || !through) return []
      const { data, error, status } = await supabase.rpc('compute_dtr_shift_sums', {
        p_detachment_ids: visibleIds,
        p_period_start:   periodStart,
        p_period_end:     through,
      })
      if (error) throw new Error(`compute_dtr_shift_sums failed: ${error.message}`)
      // A network failure can resolve as { data: null, error: null, status: 0 } (same contract as fetchAllRows).
      if (status === 0 || data == null) throw new Error('compute_dtr_shift_sums failed: no reply from the server')
      return data as DtrSumRow[]
    }
    const [idofRows, tempIdofRows, dutyRows, dtrSums, closures, saLoad] = await Promise.all([
      p.lean
        ? leanRows.then((rows) => rows.filter((r) => r.post_type === 'permanent'))
        : selectAllInChunks<{ detachment_id: string }>(visibleIds, (chunk) =>
          supabase.from('idof_entries').select('*')
            .eq('post_type', 'permanent')
            .in('detachment_id', chunk)),
      // Temporary-post IDOF rows (augmentation / temporary reduction) — feeds
      // the SEPARATE dsTempHrs/nsTempHrs figure. Never mixed into dsAuthHrs/
      // nsAuthHrs (owner decision 2026-09-24).
      p.lean
        ? leanRows.then((rows) => rows.filter((r) => r.post_type === 'temporary'))
        : selectAllInChunks<{ detachment_id: string }>(visibleIds, (chunk) =>
          supabase.from('idof_entries').select('*')
            .eq('post_type', 'temporary')
            .in('detachment_id', chunk)),
      dutyRead(),
      sumRead(),
      // Closed periods of reopened stores, for the "was it served on this day" rule; no read without a candidate.
      loadClosedPeriods(supabase, visibleDets.filter((d) => d.status === 'terminated' && d.end_date).map((d) => d.id)),
      // The canonical SA per detachment for the group rows (store-group extra E6,
      // decision D6): ONE SQL rule (store_group_sa_key), keyed by detachment so a
      // store with no client keeps its SA. Chunked inside loadSaBuckets.
      p.lean ? Promise.resolve({ buckets: new Map<string, SaBucket>(), error: null as string | null }) : loadSaBuckets(supabase, visibleIds),
    ])
    saBuckets = saLoad.buckets
    saBucketsError = saLoad.error

    // Lean: per-detachment sum lookup from the RPC result.
    const dtrSumByDet = new Map<string, { ds: number; ns: number }>()
    for (const r of dtrSums) {
      dtrSumByDet.set(r.detachment_id, { ds: Number(r.ds_actual_hrs) || 0, ns: Number(r.ns_actual_hrs) || 0 })
    }
    const dutyByDet = new Map<string, DutyRow[]>()
    for (const r of dutyRows) {
      const arr = dutyByDet.get(r.detachment_id)
      if (arr) arr.push(r)
      else dutyByDet.set(r.detachment_id, [r])
    }

    // A store the SQL key leaves unassigned (no SA, no raw name) still reads as its
    // Detachment Commander's site (owner decision 2026-10-06: Inoza Tower has only a
    // DC) — a display label below the one SA rule, never part of it. Skipped when the
    // keys failed to load: every store is then headingless, and a DC heading on some
    // of them would read as if the rest had none.
    if (!saBucketsError && !p.lean) {
      const unassignedIds = visibleIds.filter((id) => (saBuckets.get(id) ?? UNASSIGNED).saKey === UNASSIGNED_SA_KEY)
      const dc = await loadDcHeadings(supabase, unassignedIds)
      dcByDetachment = dc.dcByDet
      dcNameById = dc.dcNameById
    }
    // A visible store missing from the keys should not happen (both reads run under
    // the same RLS); relabel it Unassigned rather than drop its hours, and say so once.
    const missingBuckets = saBucketsError || p.lean ? 0 : visibleIds.filter((id) => !saBuckets.has(id)).length
    if (missingBuckets) console.warn('[manhour-deviation] visible stores had no SA key row; listed as Unassigned', { count: missingBuckets })

    // Pre-index IDOF rows by detachment_id BEFORE the per-detachment loop.
    // Without this, each iteration scans the full idofRows — O(D × N) work.
    // With the index it's O(D + N).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type AnyRow = any
    const idofByDet = new Map<string, AnyRow[]>()
    for (const r of (idofRows ?? []) as AnyRow[]) {
      const arr = idofByDet.get(r.detachment_id)
      if (arr) arr.push(r)
      else idofByDet.set(r.detachment_id, [r])
    }
    const tempIdofByDet = new Map<string, AnyRow[]>()
    for (const r of (tempIdofRows ?? []) as AnyRow[]) {
      const arr = tempIdofByDet.get(r.detachment_id)
      if (arr) arr.push(r)
      else tempIdofByDet.set(r.detachment_id, [r])
    }
    // Pre-compute DOW for each counted date, once rather than per (detachment × date).
    const datesWithDow = countedDates(periodStart, through)
    const startDow = new Date(periodStart + 'T12:00:00Z').getUTCDay()
    const dsKeyP   = DS_DOW_KEYS[startDow]
    const nsKeyP   = NS_DOW_KEYS[startDow]

    for (const det of visibleDets) {
      const detIdofRows = idofByDet.get(det.id) ?? []
      const detTempIdofRows = tempIdofByDet.get(det.id) ?? []
      const isServed = (date: string) => isServedOn(det, date, closures)
      const hours = storeShiftHours(detIdofRows, detTempIdofRows, datesWithDow, isServed, p.lean ? undefined : dutyByDet.get(det.id) ?? [])
      const { dsAuthHrs, nsAuthHrs, dsTempHrs, nsTempHrs } = hours
      const dtrSum = dtrSumByDet.get(det.id)
      const dsActualHrs = p.lean ? dtrSum?.ds ?? 0 : hours.dsActualHrs
      const nsActualHrs = p.lean ? dtrSum?.ns ?? 0 : hours.nsActualHrs

      if (det.status === 'terminated') {
        if (hours.hasUnservedAuth) closedStoresWithIdofHours.push({ id: det.id, name: det.name })
        // A closed store with nothing authorized and nothing worked in the counted days is not listed at all.
        if (!hasAuthorization({ dsAuthHrs, nsAuthHrs, dsTempHrs, nsTempHrs, dsActualHrs, nsActualHrs }) && !dsActualHrs && !nsActualHrs) continue
      }

      // Daily headcount + daily authorized hours, evaluated at the period start
      // for the at-a-glance "DAY SHIFT / NIGHT SHIFT" columns; 0 for a store not served that day.
      // startDow / dsKeyP / nsKeyP are hoisted above the per-detachment loop.
      // lean: headcounts / daily hours are not computed
      const detIdofs = (p.lean || !through || !isServed(periodStart) ? [] : detIdofRows) as IdofEntry[]
      const dsHeadcount = authorizedGdsForDate(detIdofs, periodStart, 'day')
      const nsHeadcount = authorizedGdsForDate(detIdofs, periodStart, 'night')
      let dsHrsDaily = 0, nsHrsDaily = 0
      for (const r of detIdofs) {
        if (r.start_date && periodStart < r.start_date) continue
        if (r.end_date   && periodStart > r.end_date)   continue
        const sign = r.request_type === 'increase' ? 1 : -1
        const row  = r as unknown as Record<string, number | string | null>
        const hpd  = Number(row.hours_per_day ?? 8)
        dsHrsDaily += sign * Number(row[dsKeyP] ?? 0) * hpd
        nsHrsDaily += sign * Number(row[nsKeyP] ?? 0) * hpd
      }
      dsHrsDaily = Math.max(0, dsHrsDaily)
      nsHrsDaily = Math.max(0, nsHrsDaily)

      // SA bucket: the canonical SQL key (D6); a Detachment Commander heading only
      // for a store the key leaves unassigned.
      const bucket = saBuckets.get(det.id) ?? UNASSIGNED
      const { saKey, saName } = dcHeadingFor(bucket, dcByDetachment.get(det.id), dcNameById)

      // Duty-window ↔ IDOF drift verdict — computed in-loader (0 extra queries).
      // Active-only gate: matches the masterlist column, anomaly, and digest scope —
      // terminated/inactive detachments always yield 'none' (stale window is unactionable).
      // Path 3a: idofByDet was built from .eq('post_type','permanent') but
      // driftSummary → idofRowsForShift internally re-filters to increase+permanent
      // + date-effective, converging to the same result as loadDetachmentDrift.
      const detDriftInput = {
        duty_ds_start: det.duty_ds_start,
        duty_ds_end:   det.duty_ds_end,
        duty_ns_start: det.duty_ns_start,
        duty_ns_end:   det.duty_ns_end,
        shift_cutoff_time: det.shift_cutoff_time,
      }
      let driftStatus: DetDevBlock['driftStatus']
      let driftTooltip: string | undefined
      if (p.lean || !isDriftEligible({ ...detDriftInput, id: det.id, name: det.name, status: det.status })) {
        driftStatus = 'none'
      } else {
        const drift = driftSummary(detDriftInput, detIdofRows as IdofEntry[], { date: today })
        if (drift.anyDrift) {
          driftStatus = 'drift'
          // Build tooltip: collect per-shift details via collectDriftingStores
          const shifts = collectDriftingStores([{ ...detDriftInput, id: det.id, name: det.name }], idofByDet as Map<string, IdofEntry[]>, { date: today })
          if (shifts.length) {
            driftTooltip = shifts
              .map((s) => `${s.shift.toUpperCase()} ${fmtHrs(s.windowHours)}h ≠ IDOF ${s.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}`)
              .join(' · ')
          }
        } else if (drift.inSync) {
          driftStatus = 'in_sync'
        } else {
          driftStatus = 'none'
        }
      }

      blocks.push({
        id: det.id, name: det.name,
        dsAuthHrs, dsActualHrs, nsAuthHrs, nsActualHrs,
        dsTempHrs, nsTempHrs,
        ...(p.lean ? {} : { dsGap: hours.dsGap, nsGap: hours.nsGap }),
        dsHeadcount, nsHeadcount,
        dsHrsDaily, nsHrsDaily,
        dutyDsStart: det.duty_ds_start, dutyDsEnd: det.duty_ds_end,
        dutyNsStart: det.duty_ns_start, dutyNsEnd: det.duty_ns_end,
        saKey, saName,
        driftStatus,
        driftTooltip,
      })
    }

    // Collect all drifting store-shifts across the period's visible detachments.
    // Done once after the per-det loop so it's a single O(D) collectDriftingStores
    // call rather than N per-block calls. The UI bundle (next bundle) reads this to
    // render a Resolve button without re-querying IDOFs.
    // Active-only gate: matches the masterlist column, anomaly, and digest scope
    // (the #443 invariant). Filter to isDriftEligible detachments before passing to
    // collectDriftingStores so driftingStores never includes terminated/inactive dets.
    // `idofByDet` and `today` are both in scope here (idofByDet is in this block;
    // today was declared at the outer function level via todayPHT()).
    const eligibleDetInputs = visibleDets
      .filter((det) => !p.lean && isDriftEligible({
        id:                det.id,
        name:              det.name,
        status:            det.status,
        duty_ds_start:     det.duty_ds_start,
        duty_ds_end:       det.duty_ds_end,
        duty_ns_start:     det.duty_ns_start,
        duty_ns_end:       det.duty_ns_end,
        shift_cutoff_time: det.shift_cutoff_time,
      }))
      .map((det) => ({
        id:                det.id,
        name:              det.name,
        duty_ds_start:     det.duty_ds_start,
        duty_ds_end:       det.duty_ds_end,
        duty_ns_start:     det.duty_ns_start,
        duty_ns_end:       det.duty_ns_end,
        shift_cutoff_time: det.shift_cutoff_time,
      }))
    driftingStores = collectDriftingStores(
      eligibleDetInputs,
      idofByDet as Map<string, IdofEntry[]>,
      { date: today },
    )
  }

  return {
    blocks,
    periods,
    periodStart,
    periodEnd,
    countedThrough: through,
    closedStoresWithIdofHours,
    allDetachments: allDets.map((d) => ({ id: d.id, name: d.name })),
    driftingStores,
    saBucketsError,
  }
}
