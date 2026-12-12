import { createAdminClient } from '@/lib/supabase/admin'

/** Current consecutive duty streak (days) for one guard.
 *
 *  Wraps the SECURITY DEFINER RPC `get_current_duty_streaks`, which reads
 *  `v_dtr_duty_streak_current` — a matview correctly REVOKE'd from
 *  `authenticated`, so this RPC is the deliberate path around it.
 *
 *  🚨 SERVICE KEY, and `employeeId` MUST be server-derived. `p_guard_id` is just
 *  a filter: the function does no authorization of its own, so passing NULL —
 *  or somebody else's id — returns the whole org. Until 20260907150000 the RPC
 *  was granted to `authenticated`, which meant any of the ~638 plain guard
 *  logins could POST to it directly and read every guard's duty pattern; the
 *  grant is now service_role-only and the authorization lives here, at the call
 *  site, where the caller's identity is actually known.
 *
 *  Every caller passes an id resolved from the session, never from a request
 *  parameter: the guard home page derives it as `isGuard ? ownEmployeeId : <a
 *  subject an admin picked>`, and `getOfflineIdentity()` from
 *  `findEmployeeIdForUser(user)`. Keep it that way — a caller-supplied id here
 *  would reopen exactly the hole the revoke closed. */
export async function getGuardDutyStreak(employeeId: string): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('get_current_duty_streaks', {
    p_guard_id: employeeId,
  })
  if (error || !Array.isArray(data)) return 0
  return data.reduce((m: number, r: { current_duty_streak: number }) =>
    Math.max(m, Number(r.current_duty_streak) || 0), 0)
}
