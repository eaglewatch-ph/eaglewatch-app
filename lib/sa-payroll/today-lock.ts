// lib/sa-payroll/today-lock.ts
//
// "Will a sound-off the SA files RIGHT NOW be refused because of a submitted payroll period?" — advance notice for the new
// sound-off page. The database guard (migration 20261020100001, enforce_sa_soundoff_end_open_start) stays the authority; this
// only tells the SA before they fill in the form. Two ways a filing is refused:
//   - reason 'today':      the PHT day of the new row sits in a settled period (sa_manila_period_settled);
//   - reason 'open_start': an End closes a Start that sits in a settled period (the overnight rule). Today's period can be open
//                          while End of Duty is still refused. Which Start the End pairs with is the engine's call
//                          (sa_engine_open_start_at), NOT findOpenSaStart: a stray Start can make them differ.
//
// "Settled" is the TS twin of sa_manila_period_settled: the SA's DMC row has submitted_at set OR review_status <> 'pending'. A
// settled DMC of EITHER payroll_periods twin of a window settles the window. Decided (review_status <> 'pending') beats pending
// for one window: withdrawing a pending twin would not unlock the window while a decided twin stays settled (withdrawPayrollSubmission
// only accepts pending + submitted). Today's window beats the open-Start window.
//
// The guard dates a row by its own NEW.submitted_at, so an offline-queued sound-off is judged on ITS time, not on the moment
// it syncs; this banner speaks about NOW and is advance notice only. An inactive profile reads zero rows under RLS, so it would
// show no banner: accepted, such an actor is forbidden anyway.
//
// A failed read is `unknown`, never `open`. Constant log lines only: no row data, no error text.
import { readFailed } from './read-failed'
import { phtDateOf, formatShortDatePHT } from '@/lib/datetime/pht'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'

export type TodayLock =
  | { state: 'open' }
  | { state: 'unknown' }
  | { state: 'pending' | 'decided'; reason: 'today' | 'open_start'; periodLabel: string; periodId: string }

export type LockRow = {
  payroll_period_id: string
  submitted_at: string | null
  review_status: string
  payroll_periods: { start_date: string; end_date: string; period_code: string | null } | null
}

const labelOf = (p: { start_date: string; end_date: string; period_code: string | null }): string =>
  p.period_code ?? `${formatShortDatePHT(p.start_date, { year: true })} to ${formatShortDatePHT(p.end_date, { year: true })}`

type Hit = { decided: boolean; label: string; periodId: string }

function settledAround(rows: LockRow[], date: string): Hit | null {
  let best: Hit | null = null
  for (const r of rows) {
    const p = r.payroll_periods
    if (!p || !(p.start_date <= date && date <= p.end_date)) continue
    const decided = r.review_status !== 'pending'
    if (!decided && !r.submitted_at) continue
    const hit: Hit = { decided, label: labelOf(p), periodId: r.payroll_period_id }
    // Decided beats pending; between equals the smaller label wins (twins report one deterministic code, like SQL min()).
    if (!best || (hit.decided && !best.decided) || (hit.decided === best.decided && hit.label < best.label)) best = hit
  }
  return best
}

/** `pairedStartDate`: the PHT date of the Start an End filed now would pair with (null: none). */
export function todayLockFrom(rows: LockRow[], today: string, pairedStartDate: string | null): TodayLock {
  const make = (hit: Hit, reason: 'today' | 'open_start'): TodayLock =>
    ({ state: hit.decided ? 'decided' : 'pending', reason, periodLabel: hit.label, periodId: hit.periodId })
  const t = settledAround(rows, today)
  if (t) return make(t, 'today')
  if (pairedStartDate) {
    const s = settledAround(rows, pairedStartDate)
    if (s) return make(s, 'open_start')
  }
  return { state: 'open' }
}

const UNKNOWN: TodayLock = { state: 'unknown' }

/** `now` is the request's instant (getRequestNow): the same "now" the page's `today` came from. */
export async function loadTodayLock(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saId: string,
  today: string,
  now: number,
): Promise<TodayLock> {
  let rows: LockRow[]
  try {
    const res = await Promise.resolve(
      supabase
        .from('sa_payroll_dmcs')
        .select('payroll_period_id, submitted_at, review_status, payroll_periods(start_date, end_date, period_code)')
        .eq('sa_id', saId)
        // The SQL twin sa_manila_period_settled: submitted OR decided counts as settled.
        .or('submitted_at.not.is.null,review_status.neq.pending'),
    )
    if (readFailed(res)) {
      console.error('[sa-payroll] today lock: settled rows read failed')
      return UNKNOWN
    }
    rows = (res.data ?? []) as LockRow[]
  } catch {
    console.error('[sa-payroll] today lock: settled rows read threw')
    return UNKNOWN
  }

  // Today's own period is known without the engine: show it even if the open-Start probe is unavailable.
  const todays = todayLockFrom(rows, today, null)
  if (todays.state !== 'open') return todays

  if (!hasAdminClient()) {
    console.error('[sa-payroll] today lock: no admin client for the open-Start probe')
    return UNKNOWN
  }
  try {
    const res = await Promise.resolve(
      createAdminClient().rpc('sa_engine_open_start_at', { p_sa_id: saId, p_at: new Date(now).toISOString() }),
    )
    if (readFailed(res)) {
      console.error('[sa-payroll] today lock: open-Start probe failed')
      return UNKNOWN
    }
    const first = (Array.isArray(res.data) ? res.data[0] : res.data) as { open_at?: string | null } | null | undefined
    if (!first?.open_at) return { state: 'open' }
    return todayLockFrom(rows, today, phtDateOf(first.open_at))
  } catch {
    console.error('[sa-payroll] today lock: open-Start probe threw')
    return UNKNOWN
  }
}
