// lib/manhour/crosscheck-trend-query.ts — runs both trend RPCs with a caller-provided (RLS-scoped) client.
import type { SupabaseClient } from '@supabase/supabase-js'
import { defaultWindow, halfMonthKey, windowDates } from '@/lib/manhour/crosscheck-trend'
import type { GroupBy, TrendNumeratorRow, ObservedShiftsRow } from '@/lib/manhour/crosscheck-trend'

export type TrendQueryParams = {
  from: string
  to: string
  violationTypes: string[] | null
  groupBy: GroupBy
  detachmentIds: string[] | null
}

export async function runCrosscheckTrendQuery(
  supabase: SupabaseClient,
  p: TrendQueryParams,
): Promise<{ numerator: TrendNumeratorRow[]; observed: ObservedShiftsRow[] }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const [num, obs] = await Promise.all([
    sb.rpc('manhour_crosscheck_trend', {
      p_from: p.from,
      p_to: p.to,
      p_violation_types: p.violationTypes,
      p_group_by: p.groupBy,
      p_detachment_ids: p.detachmentIds,
    }),
    sb.rpc('manhour_crosscheck_observed_shifts', {
      p_from: p.from,
      p_to: p.to,
      p_group_by: p.groupBy,
      p_detachment_ids: p.detachmentIds,
    }),
  ])
  if (num.error) throw new Error(`trend numerator: ${num.error.message}`)
  if (obs.error) throw new Error(`trend denominator: ${obs.error.message}`)
  return {
    numerator: (num.data ?? []) as TrendNumeratorRow[],
    observed: (obs.data ?? []) as ObservedShiftsRow[],
  }
}

/** Default trend window, and the wider one tried when the default is empty. */
export const DEFAULT_TREND_WINDOW = 12
export const EXTENDED_TREND_WINDOW = 24

/**
 * First paint of a trends page. Runs the default 12-half-month window; if that
 * holds no violations at all, retries the 24 window once so a site whose last
 * violations are older than six months shows them instead of an empty state.
 * `autoExtended` lets the view say it widened the window. When even the wider
 * window is empty, `latestViolationDate` is the newest violation the caller can
 * see (same RLS + detachment scope as the RPC), so the empty state can say how
 * old the data is instead of looking broken.
 */
export async function runInitialCrosscheckTrend(
  supabase: SupabaseClient,
  p: { todayIso: string; groupBy: GroupBy; detachmentIds: string[] | null },
): Promise<{
  numerator: TrendNumeratorRow[]
  observed: ObservedShiftsRow[]
  windowSize: number
  autoExtended: boolean
  latestViolationDate: string | null
}> {
  const latestKey = halfMonthKey(p.todayIso)
  const run = (size: number) => {
    const { fromKey } = defaultWindow(latestKey, size)
    const { from, to } = windowDates(fromKey, latestKey, p.todayIso)
    return runCrosscheckTrendQuery(supabase, {
      from, to, violationTypes: null, groupBy: p.groupBy, detachmentIds: p.detachmentIds,
    })
  }
  const first = await run(DEFAULT_TREND_WINDOW)
  if (first.numerator.length > 0) {
    return { ...first, windowSize: DEFAULT_TREND_WINDOW, autoExtended: false, latestViolationDate: null }
  }
  const wider = await run(EXTENDED_TREND_WINDOW)
  if (wider.numerator.length > 0) {
    return { ...wider, windowSize: EXTENDED_TREND_WINDOW, autoExtended: true, latestViolationDate: null }
  }
  return {
    ...first,
    windowSize: DEFAULT_TREND_WINDOW,
    autoExtended: false,
    latestViolationDate: await latestViolationDate(supabase, p.detachmentIds),
  }
}

/** Newest `biometric_violations.work_date` visible to this client, or null
 *  (none, or the read failed — the empty state then just omits the date). */
async function latestViolationDate(
  supabase: SupabaseClient,
  detachmentIds: string[] | null,
): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (supabase as any)
    .from('biometric_violations')
    .select('work_date')
    .order('work_date', { ascending: false })
    .limit(1)
  // wide-scope-ok: the same id list the trend RPCs above receive — a
  // supervisor's own coverage (a few detachments); admins pass null.
  if (detachmentIds) q = q.in('detachment_id', detachmentIds)
  const { data, error } = await q
  if (error || !data?.length) return null
  return (data[0] as { work_date: string }).work_date
}
