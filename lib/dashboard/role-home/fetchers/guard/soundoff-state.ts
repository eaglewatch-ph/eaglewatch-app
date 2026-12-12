import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { pickDutyWinner } from '@/lib/soundoff/duty-state'

export type SoundoffEvent = { type: string; submitted_at: string }
export type TodaySoundoffState = {
  state: 'not_started' | 'on_duty' | 'ended' | 'day_off'
  startedAt: string | null
  endedAt: string | null
}

/** Pure: given today's guard_soundoff events (any order), derive the duty
 *  state for the hero. Built on the shared precedence core (start > end >
 *  day_off — see lib/soundoff/duty-state.ts) so the hero, the SA monitor, and
 *  the DTR trigger all agree. A worked shift (a start today) wins over a
 *  day_off; a day_off in turn wins over an orphan end that belongs to a prior
 *  day (an NS guard who ended at 06:00 then filed a rest-day Day-Off). */
export function deriveTodaySoundoffState(rows: SoundoffEvent[]): TodaySoundoffState {
  const sorted = [...rows].sort((a, b) => a.submitted_at.localeCompare(b.submitted_at))
  const winner = pickDutyWinner(sorted)
  const lastStart = [...sorted].reverse().find((r) => r.type === 'start') ?? null
  const lastEnd = [...sorted].reverse().find((r) => r.type === 'end') ?? null

  if (!winner) return { state: 'not_started', startedAt: null, endedAt: null }

  if (winner.type === 'start') {
    // Worked today: on_duty while the latest start has no closing end after it.
    if (lastStart && (!lastEnd || lastEnd.submitted_at < lastStart.submitted_at)) {
      return { state: 'on_duty', startedAt: lastStart.submitted_at, endedAt: null }
    }
    return {
      state: 'ended',
      startedAt: lastStart?.submitted_at ?? null,
      endedAt: lastEnd?.submitted_at ?? null,
    }
  }

  if (winner.type === 'end') {
    // Orphan end (no same-day start): it closes a prior day's shift (e.g. an NS
    // guard who ended this morning). If the guard ALSO filed a day_off today,
    // the rest day wins — the end belonged to yesterday. Otherwise show 'ended'
    // (an SA-backfilled end with no start still reads as a completed shift).
    if (rows.some((r) => r.type === 'day_off')) {
      return { state: 'day_off', startedAt: null, endedAt: null }
    }
    return { state: 'ended', startedAt: null, endedAt: lastEnd?.submitted_at ?? null }
  }

  // winner.type === 'day_off' (no worked sound-off today).
  return { state: 'day_off', startedAt: null, endedAt: null }
}

/** Reader: today's (PHT) sound-off events for a guard, by guard_id.
 *  guard_soundoffs has NO status column — never select it.
 *  First the my_soundoffs_on RPC (#3292): it reads the rows of EVERY login of the guard, where a plain guard's RLS read sees only the rows
 *  that login filed (a Start filed from the other login read as "no Start today"). It answers nothing for a caller who does not own the guard
 *  (an admin viewing a guard's home), and it is missing until its migration is live: an error or an empty answer falls back to the direct
 *  RLS read, which is exactly what this reader did before. */
export async function getGuardTodaySoundoffState(
  supabase: unknown,
  employeeId: string,
): Promise<TodaySoundoffState> {
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: own, error: rpcError } = await (supabase as any).rpc('my_soundoffs_on', { p_guard: employeeId, p_day: today })
  if (!rpcError && Array.isArray(own) && own.length > 0) return deriveTodaySoundoffState(own as SoundoffEvent[])

  const { gteUtc, lteUtc } = phtDayBoundsUtc(today)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_soundoffs')
    .select('type, submitted_at')
    .eq('guard_id', employeeId)
    .gte('submitted_at', gteUtc)
    .lte('submitted_at', lteUtc)
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(20)
  return deriveTodaySoundoffState((data ?? []) as SoundoffEvent[])
}
