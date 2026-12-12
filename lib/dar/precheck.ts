// lib/dar/precheck.ts — local mirror of submit-core.ts's row rules (lines ~296-340). Pure and client-safe.
// The server stays the authority; this only lets a form skip a paid step for a save it will certainly refuse.
import { isPresentCode } from './status-codes'
import { endsBeforeStart, exceedsStorableHours } from './pht-time'

export type SentRow = {
  post_id: string; shift: 'DS' | 'NS'; guard_id: string | null; status_code: string
  time_in: string | null; time_out: string | null; unmanned_reason?: string | null
}

const list = (named: string[]) => named.slice(0, 5).join(', ') + (named.length > 5 ? `, +${named.length - 5} more` : '')
const plural = (n: number) => (n === 1 ? '' : 's')

export function noTimeInMessage(named: string[]): string {
  return `${named.length} post${plural(named.length)} marked present ${named.length === 1 ? 'has' : 'have'} no time in: ${list(named)}. Enter a time in, or change the status.`
}
export function backwardsTimesMessage(named: string[]): string {
  return `${named.length} post${plural(named.length)} ${named.length === 1 ? 'has a' : 'have'} time out at or before the time in: ${list(named)}. For a night shift the time out is the NEXT day — check the date on the time out.`
}
export function overlongTimesMessage(named: string[]): string {
  return `${named.length} post${plural(named.length)} ${named.length === 1 ? 'has a' : 'have'} time that is not a valid date and time, or a time out more than 999 hours after the time in, which the timesheet cannot hold: ${list(named)}. Check the dates.`
}

/** The first message the server would refuse this submit with, or null. Rows are the values AS SENT. */
export function darSubmitPrecheck(rows: SentRow[], label: (r: SentRow) => string): string | null {
  const named = (r: SentRow) => `${label(r)} (${r.shift})`
  for (const r of rows) {
    if (!r.status_code) return `Missing status for post ${r.post_id}/${r.shift}`
    if (r.guard_id == null && (!r.unmanned_reason || !r.unmanned_reason.trim())) return `Unmanned post ${label(r)} (${r.shift}) requires a reason`
  }
  const noTimeIn = rows.filter((r) => r.guard_id != null && isPresentCode(r.status_code) && !r.time_in)
  if (noTimeIn.length > 0) return noTimeInMessage(noTimeIn.map(named))
  const overlong = rows.filter((r) => exceedsStorableHours(r.time_in, r.time_out))
  if (overlong.length > 0) return overlongTimesMessage(overlong.map(named))
  const backwards = rows.filter((r) => endsBeforeStart(r.time_in, r.time_out))
  if (backwards.length > 0) return backwardsTimesMessage(backwards.map(named))
  return null
}
