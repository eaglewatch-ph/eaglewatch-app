// Attaches what the 7th-Day Duty tab knows to the `seven_day` rows of a Non-Compliance page. Used by BOTH the first render (noncompliance-loader.ts)
// and the paging action (noncompliance-actions.ts), so page 2+ and a kind-pill reload never fall back to the old menu by accident.
//
// The viewer is authorized by the caller; what they may SEE is decided by the database (seven_day_lookup is SECURITY INVOKER, RLS applies).
// Per `eligible`: case -> status + link; awaiting_sync -> "Queued"; pre_floor / inactive -> no state (the legacy menu). A failed lookup, or an
// answer that does not cover a row, fails CLOSED: "Status unavailable" with no menu, never the legacy menu on a day the new flow may own.
import 'server-only'
import { lookupSevenDay } from '@/lib/seven-day/load'
import type { SevenDayLookupRow } from '@/lib/seven-day/types'
import type { KindedDeviationRow, SevenDayRowState } from '@/components/reports/NonComplianceDashboard'

const keyOf = (guardId: string, workDate: string) => `${guardId}|${workDate}`

function stateOf(a: SevenDayLookupRow | undefined): SevenDayRowState | undefined {
  if (!a) return { state: 'unavailable' }
  switch (a.eligible) {
    case 'case':
      return a.duty_id && a.status ? { state: 'case', dutyId: a.duty_id, status: a.status } : { state: 'unavailable' }
    case 'awaiting_sync':
      return { state: 'queued' }
    case 'pre_floor':
    case 'inactive':
      return undefined
    default:
      return { state: 'unavailable' }
  }
}

/** Sets `sevenDay` on the `seven_day` rows (in place; they are fresh from the mapper). Other kinds are untouched and make no call. */
export async function attachSevenDay(rows: KindedDeviationRow[]): Promise<void> {
  const sevenDay = rows.filter((r) => r.kind === 'seven_day')
  if (sevenDay.length === 0) return
  const keys = sevenDay.flatMap((r) => (r.guardId ? [{ guardId: r.guardId, workDate: r.date }] : []))
  const res = await lookupSevenDay(keys)
  if (!('ok' in res)) {
    for (const r of sevenDay) r.sevenDay = { state: 'unavailable' }
    return
  }
  const byKey = new Map(res.data.map((a) => [keyOf(a.guard_id, a.work_date), a]))
  for (const r of sevenDay) {
    // A row with no guard has no key to look up: it can never have a case, so it keeps the legacy menu like a pre-floor day.
    if (!r.guardId) continue
    const s = stateOf(byKey.get(keyOf(r.guardId, r.date)))
    if (s) r.sevenDay = s
  }
}
