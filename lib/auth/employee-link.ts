// lib/auth/employee-link.ts
//
// The wording of a failed employee-link read (#2096): "could not verify", retryable — never "no employee linked". Writers that
// resolve the caller's employee row via findEmployeeIdForUserRead return this on readFailed. Submit paths that an offline replay
// can reach also carry retryAfter (ROLE_CHECK_RETRY / UNVERIFIED); the plain online actions use this text only.
export const EMPLOYEE_LINK_UNVERIFIED = 'Could not verify your account right now. Please try again.'

/** True when an employees lookup that used `.single()` / `.maybeSingle()` FAILED, as opposed to finding nothing. PostgREST answers
 *  "no row" / "more than one row" to `.single()` with PGRST116, which is a genuine no-link; any other error, or a dead
 *  connection (status 0), is "could not verify" and must stay retryable (#2096). */
export function employeeReadFailed(res: { error?: { code?: string } | null; status?: number }): boolean {
  return res.status === 0 || (!!res.error && res.error.code !== 'PGRST116')
}
