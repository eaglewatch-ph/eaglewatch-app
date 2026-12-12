// lib/sa-payroll/corrections/settled-window.ts  (SERVER-ONLY: service-role reads)
//
// "Is this instant (or set of instants) inside a SETTLED payroll window?" — the app-level twin of the SQL helper
// sa_correction_settled_periods that trash_sa_soundoffs_guarded and the correction RPCs use. Windows are the PADDED
// fetch windows (windows.ts), a window is settled when ANY DMC of the SA for that period window is submitted or
// decided (PR 1's twin predicate, matched by window so both batch twins count).
//
// Used where there is no RPC to ask: the admin Edit of an SA sound-off (an UPDATE; the guarded Trash RPC does its own
// check under the per-SA lock). Not race-free on its own (no lock), see the FU-2 report. A failed read is UNKNOWN,
// never "not settled".
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readFailed } from '../read-failed'
import { readSaPeriods, type SaPeriod } from '../periods'
import { affectedWindows, type SaWindow } from './windows'
import { submittedPeriodsMessage } from './commit'

const settledTwin = (r: { submitted_at: string | null; review_status: string }) => r.submitted_at !== null || r.review_status !== 'pending'

/** Codes of the given windows that hold a settled DMC of this SA, matched by WINDOW. Throws on a failed read. */
export async function settledCodesForWindows(admin: SupabaseClient, saId: string, windows: SaWindow[], periods: SaPeriod[]): Promise<string[]> {
  const hits = await Promise.all(windows.map(async (w) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error, status } = await Promise.resolve((admin as any).from('sa_payroll_dmcs')
      .select('id, review_status, submitted_at, payroll_periods!inner(start_date, end_date)')
      .eq('sa_id', saId).eq('payroll_periods.start_date', w.startDate).eq('payroll_periods.end_date', w.endDate))
    // A failed read (error OR a lost response: status 0, no error, no data) is UNKNOWN, never 'no settled DMC'.
    if (readFailed({ error, status })) throw error ?? new Error('settled-window read lost its response')
    return ((data ?? []) as { submitted_at: string | null; review_status: string }[]).some(settledTwin) ? w : null
  }))
  return hits.filter((w): w is SaWindow => w !== null)
    .map((w) => periods.find((p) => p.start_date === w.startDate && p.end_date === w.endDate)?.period_code ?? `${w.startDate} to ${w.endDate}`)
}

export type SettledCheck = { ok: true; codes: string[] } | { ok: false }

/** The settled periods touched by these instants of one SA. `ok:false` = unreadable (callers refuse). A caller looping over
 *  several SAs passes the periods it already read (`knownPeriods`) so the list is read once, not once per SA. */
export async function settledPeriodsForInstants(admin: SupabaseClient, saId: string, instants: string[], knownPeriods?: SaPeriod[]): Promise<SettledCheck> {
  try {
    let periods = knownPeriods
    if (!periods) {
      const read = await readSaPeriods(admin)
      if (!read.ok) return { ok: false }
      periods = read.periods
    }
    const windows = affectedWindows(periods, instants)
    if (windows.length === 0) return { ok: true, codes: [] }
    return { ok: true, codes: await settledCodesForWindows(admin, saId, windows, periods) }
  } catch (error) {
    console.error('[sa-payroll/corrections] settled-window read failed', { error })
    return { ok: false }
  }
}

/** The refusal text for a settled window, or null when the edit may go ahead. */
export function settledRefusal(check: SettledCheck, unknownMessage: string): string | null {
  if (!check.ok) return unknownMessage
  return check.codes.length > 0 ? submittedPeriodsMessage(check.codes) : null
}
