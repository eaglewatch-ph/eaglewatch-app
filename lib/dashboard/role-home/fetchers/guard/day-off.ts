import { getRequestTodayPHT } from '@/lib/datetime/request-now'

/** Pure: soonest day-off start_date that is today or later. */
export function pickNextDayOff(reqs: { start_date: string }[], today: string): string | null {
  const future = reqs.map((r) => r.start_date).filter((d) => d >= today).sort()
  return future[0] ?? null
}

/** Reader: next scheduled day-off, derived from approved swap/consec-DO
 *  requests for this guard. (No rest-day schedule source exists; this is
 *  request-derived only — empty when none filed.) */
export async function getGuardNextDayOff(supabase: unknown, employeeId: string): Promise<string | null> {
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('guard_requests')
    .select('start_date')
    .eq('subject_guard_id', employeeId)
    .in('request_type', ['swap_day_off', 'consecutive_day_off'])
    .eq('status', 'approved')
    .gte('start_date', today)
    .order('start_date', { ascending: true })
    .limit(10)
  return pickNextDayOff((data ?? []) as { start_date: string }[], today)
}
