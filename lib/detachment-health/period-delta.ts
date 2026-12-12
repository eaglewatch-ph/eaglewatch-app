// lib/detachment-health/period-delta.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { getAccessibleDetachmentIds } from '@/lib/dtr-scope'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { eachDayPHT, dayOfWeekPHT } from '@/lib/datetime/pht'

// DOW-keyed IDOF count columns (Sun..Sat), mirroring
// manhour-deviation-loader.ts. Index 0 = Sunday to match JS getUTCDay().
const DS_DOW_KEYS = ['sun_ds_count','mon_ds_count','tue_ds_count','wed_ds_count','thu_ds_count','fri_ds_count','sat_ds_count'] as const
const NS_DOW_KEYS = ['sun_ns_count','mon_ns_count','tue_ns_count','wed_ns_count','thu_ns_count','fri_ns_count','sat_ns_count'] as const

export type ManhourDeltaResult = {
  /** actual − (billed + temporary) for the current period — judged against
   *  PERMANENT + TEMPORARY authorization (owner decision 2026-09-24), so an
   *  approved augmentation no longer reads as unexplained excess and a
   *  temporary reduction no longer reads as shortfall. Positive = over,
   *  negative = under, matching the Manpower Deviation dashboard's sign
   *  convention (ManhoursDeviationView: totalActual − totalAuth). */
  deltaHrs: number
  /** Billed (permanent IDOF) hours for the period — UNCHANGED in meaning;
   *  never includes temporary lines. */
  billedHrs: number
  /** Signed authorised TEMPORARY hours for the period — augmentation
   *  (tenant-paid, positive) or temporary reduction (negative). A SEPARATE
   *  figure, kept out of billedHrs; callers label it "Augmentation
   *  (tenant-paid)" / "Temporary reduction", hidden when 0. */
  temporaryHrs: number
}

// Returns manhour deviation in hours for the CURRENT payroll period, scoped
// to one detachment. Returns null when the detachment has no batch / no
// current period.
//
// Billed (authorized) hours mirror manhour-deviation-loader.ts:242-258 exactly:
// iterate each date in the period, sum active IDOF rows weighted by their own
// hours_per_day, DOW-keyed, request_type-signed (increase +1 / decrease −1),
// clamped to ≥0 per date. Actual hours come from compute_dtr_shift_sums, which
// sums dtr_entries.hours_rendered split by shift. temporaryHrs mirrors
// computeTemporaryHoursByShift in lib/manhour/period-snapshot-pure.ts — keep
// the two in sync.
// Role gate: had no check at all. idof_entries (`idof_read_all`, qual=true)
// and payroll_periods (qual=true) are readable by ANY authenticated user via
// RLS, so this billed-vs-actual manhour figure leaked to a plain guard
// regardless of role — the app layer was the only place authorization could
// have lived, and it didn't.
//
// Detachment-scope check: until now, once past the role gate, an SA/supervisor
// could hand this action ANY detachmentId and pull its real manhour-deviation
// figure (actual − billed hours for the current period) regardless of whether
// they were assigned to that site — the role gate alone only proves "SA/
// supervisor/admin", not "assigned to THIS detachment". Intersect against
// getAccessibleDetachmentIds() (null = admin, bypasses) per CLAUDE.md
// invariant #8; an out-of-scope detachment returns the same `null` this
// function already returns for "no batch / no current period" — no new shape.
export async function getDetachmentManhourDeltaPeriod(
  detachmentId: string,
): Promise<ManhourDeltaResult | null> {
  const access = await requireSupervisorOrAdmin()
  const supabase = await createClient()

  const allowed = await getAccessibleDetachmentIds(supabase, access.userId, access.isAdmin)
  if (allowed !== null && !allowed.includes(detachmentId)) return null

  const today = getRequestTodayPHT() // 'YYYY-MM-DD' PHT

  // --- current period via the detachment's batch ---
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: det } = await (supabase as any)
    .from('detachments').select('batch_id').eq('id', detachmentId).maybeSingle()
  const batchId = (det as { batch_id: string | null } | null)?.batch_id
  if (!batchId) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: period } = await (supabase as any)
    .from('payroll_periods')
    .select('start_date, end_date')
    .eq('batch_id', batchId)
    .lte('start_date', today)
    .gte('end_date', today)
    .maybeSingle()
  if (!period) return null
  const periodStart: string = period.start_date
  const periodEnd: string = period.end_date

  // --- actual hours (RPC) + IDOF rows (permanent + temporary), parallel ---
  // These two reads are independent once the period is known; parallelize
  // per the project's "always parallelize independent queries" rule. IDOF is
  // fetched unfiltered by post_type — permanent feeds billedHrs (MATCHING the
  // reference loader, manhour-deviation-loader.ts:170), temporary feeds the
  // SEPARATE temporaryHrs figure (owner decision 2026-09-24). Both are split
  // client-side below. Paged (fetchAllRows, unique `id` tiebreak) and limited
  // to lines overlapping the period, so neither post type can crowd the other
  // out of a capped response — billedHrs must not move because temporary
  // lines exist. (.lte on start_date assumes it is never NULL — true on live.)
  const [dtrRes, allRows] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('compute_dtr_shift_sums', {
      p_detachment_ids: [detachmentId],
      p_period_start: periodStart,
      p_period_end: periodEnd,
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fetchAllRows<any>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('idof_entries')
        .select('post_type, request_type, start_date, end_date, hours_per_day, ' +
          DS_DOW_KEYS.join(', ') + ', ' + NS_DOW_KEYS.join(', '))
        .eq('detachment_id', detachmentId)
        .in('post_type', ['permanent', 'temporary'])
        .lte('start_date', periodEnd)
        .or(`end_date.is.null,end_date.gte.${periodStart}`)),
  ])
  const sum = (dtrRes.data ?? [])[0] as { ds_actual_hrs?: number; ns_actual_hrs?: number } | undefined
  const actualHrs = (Number(sum?.ds_actual_hrs) || 0) + (Number(sum?.ns_actual_hrs) || 0)
  const permRows = allRows.filter((r) => r.post_type === 'permanent')
  const tempRows = allRows.filter((r) => r.post_type === 'temporary')

  // Duplicated in lib/manhour/period-snapshot-pure.ts:computeBilledHours — keep in sync.
  let billedHrs = 0
  // Duplicated in lib/manhour/period-snapshot-pure.ts:computeTemporaryHoursByShift
  // — keep in sync. Per shift per date: clamp(perm+temp,0) − clamp(perm,0), so a
  // temporary reduction can never push effective authorization below zero.
  let temporaryHrsRaw = 0
  // Iterate each date in [periodStart, periodEnd] inclusive.
  for (const date of eachDayPHT(periodStart, periodEnd)) {
    const dow = dayOfWeekPHT(date) // 0=Sun..6=Sat
    const dsKey = DS_DOW_KEYS[dow]
    const nsKey = NS_DOW_KEYS[dow]
    const signedSum = (rows: typeof allRows) => {
      let ds = 0, ns = 0
      for (const r of rows) {
        if (r.start_date && date < r.start_date) continue
        if (r.end_date && date > r.end_date) continue
        const sign = r.request_type === 'increase' ? 1 : -1
        const hpd = Number(r.hours_per_day ?? 8)
        ds += sign * Number(r[dsKey] ?? 0) * hpd
        ns += sign * Number(r[nsKey] ?? 0) * hpd
      }
      return { ds, ns }
    }
    const perm = signedSum(permRows)
    const temp = signedSum(tempRows)
    billedHrs += Math.max(0, perm.ds) + Math.max(0, perm.ns)
    temporaryHrsRaw += (Math.max(0, perm.ds + temp.ds) - Math.max(0, perm.ds))
                      + (Math.max(0, perm.ns + temp.ns) - Math.max(0, perm.ns))
  }
  const temporaryHrs = Math.round(temporaryHrsRaw * 10) / 10

  // Deviation: actual − (billed + temporary) — judged against permanent +
  // temporary authorization (matches dashboard sign convention). 1 decimal.
  const deltaHrs = Math.round((actualHrs - (billedHrs + temporaryHrs)) * 10) / 10
  return { deltaHrs, billedHrs: Math.round(billedHrs * 10) / 10, temporaryHrs }
}
