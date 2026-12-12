import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { deriveTodaySoundoffState, type TodaySoundoffState } from '@/lib/dashboard/role-home/fetchers/guard/soundoff-state'

/** A failed read is unknown, never "not on duty": the home card and the header pill say so instead of "Off Duty" /
 *  "Not sounded off today". Carries no times on purpose. */
export type SaSoundoffStateUnavailable = { state: 'unavailable'; startedAt: null; endedAt: null }
export type SaTodaySoundoffState = TodaySoundoffState | SaSoundoffStateUnavailable

/** One shared, frozen instance: nothing can mutate the "could not read" answer for the next caller. */
const UNAVAILABLE: Readonly<SaSoundoffStateUnavailable> = Object.freeze({ state: 'unavailable' as const, startedAt: null, endedAt: null })

/** Today's (PHT) SA sound-off duty state, keyed by sa_id (= employees.id). Strict: an errored read (or one that never
 *  reached the server, status 0) is `unavailable`, not an empty list that derives `not_started`. */
export async function getSaTodaySoundoffState(supabase: unknown, saEmployeeId: string): Promise<SaTodaySoundoffState> {
  const { gteUtc, lteUtc } = phtDayBoundsUtc(getRequestTodayPHT())
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('sa_soundoffs')
    .select('type, submitted_at')
    .eq('sa_id', saEmployeeId)
    .gte('submitted_at', gteUtc)
    .lte('submitted_at', lteUtc)
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(20)
  if (readFailed(res) || !Array.isArray(res.data)) return UNAVAILABLE
  return deriveTodaySoundoffState(res.data as { type: string; submitted_at: string }[])
}

/** The header pill for a duty state. An unreadable state is its own pill: "Off Duty" would tell an SA who is on shift
 *  that they are not. */
export function saDutyPill(state: SaTodaySoundoffState): { label: string; tone: 'ok' | 'warn' | 'muted' } {
  if (state.state === 'on_duty') return { label: 'On Duty', tone: 'ok' }
  if (state.state === 'day_off') return { label: 'Day Off', tone: 'muted' }
  if (state.state === 'ended') return { label: 'Duty Done', tone: 'muted' }
  if (state.state === 'unavailable') return { label: 'Duty status unknown', tone: 'warn' }
  return { label: 'Off Duty', tone: 'warn' }
}
