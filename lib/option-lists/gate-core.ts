import 'server-only'
import { getAuthUser } from '@/lib/auth'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isActiveAccount } from './active'

// NOT a 'use server' file: it exports a constant, and it is not an action. The ROLE and SECTION gates
// (`requireAdmin()` + `requireSectionEdit('<key>')`, or `requireAdminSectionEdit`) deliberately stay in each
// action file, so `npm run lint:authz` keeps seeing a same-file gate on every export.

export const NOT_ACTIVE_MESSAGE = 'Your account is not active.'

export type GateTail = { ok: true; actor: string | null } | { ok: false; error: string }

/**
 * One unit of the per-user write limit (default_server_action). For the plain management actions (label CRUD, store-type
 * CRUD) that have no active-account tail: call it AFTER requireAdmin + requireSectionEdit, so a refused caller is never
 * charged, and return the error in the action's own { error } shape. Same bucket as the tail's charge.
 */
export async function chargeUserWrite(user: { id: string } | null): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!user) return { ok: false, error: 'Not authenticated' }
  const limit = await rateGate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  return { ok: true }
}

/**
 * The tail every managed-list gate shares, run AFTER the caller's own role + section checks:
 *   1. the account must be ACTIVE now (the inline actions and the merge/undo RPCs run on the service key, which
 *      bypasses RLS's is_active_user(); unlinking an employee keeps the admin roles while setting status = 'pending');
 *   2. a WRITE (`charge`) also spends one unit of the per-user rate limit, after the auth checks, so a caller who is
 *      refused is never charged (exactly like createRehireClearanceTag);
 *   3. the actor id for the audit trail / the RPCs' `p_actor`.
 */
export async function activeAccountGateTail(charge: boolean): Promise<GateTail> {
  if (!(await isActiveAccount())) return { ok: false, error: NOT_ACTIVE_MESSAGE }
  const user = await getAuthUser()
  if (charge) {
    const charged = await chargeUserWrite(user)
    if (!charged.ok) return charged
  }
  return { ok: true, actor: user?.id ?? null }
}
