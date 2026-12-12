import 'server-only'

// ONE movement_submit quota token for a two-step server action (R1-B1, #2139): "Reassign to an open store" pre-checks the movement quota
// BEFORE step (a) (the revert) so a spent quota refuses the whole thing while nothing has changed, and step (b) files through
// submitMovement, which gates the same bucket. Gating twice spends two tokens: on the last slot the pre-check passed, (a) committed, and (b)
// was refused. So the pre-check RESERVES the token (reserveMovementQuota) and step (b) hands the reservation back to submitMovement, which
// consumes it instead of spending again (gateMovementSubmit).
//
// Not forgeable from a client: this module is server-only (not a server action) and a reservation is an object IDENTITY held in a
// module-private WeakSet. A client can only send JSON/FormData, which can never reproduce an object that is a member of that set, so no
// exported action's input can switch the quota off. A reservation is single-use and bound to the user who reserved it; anything else
// (absent, a look-alike object, another user's, already used) falls through to the ordinary gate.

import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { peekRateLimit } from '@/lib/rate-limit/check'
import { RATE_LIMITS } from '@/lib/rate-limit/limits'

declare const reservationBrand: unique symbol
export type MovementQuotaReservation = Readonly<{ userId: string; [reservationBrand]: true }>

const live = new WeakSet<object>()

export type QuotaResult = { ok: true } | { ok: false; error: string }

function refusal(limit: Extract<Awaited<ReturnType<typeof gate>>, { allowed: false }>): { ok: false; error: string } {
  // raw-db-error-ok: rateLimitError builds our own fixed "too many requests" sentence; it is not a database error.
  return { ok: false, error: rateLimitError(limit, 'movement_submit').message }
}

/** The pre-check: spends ONE movement_submit token now and returns the reservation step (b) redeems, or the rate-limit sentence. */
export async function reserveMovementQuota(
  userId: string,
): Promise<{ ok: true; reservation: MovementQuotaReservation } | { ok: false; error: string }> {
  const limit = await gate('movement_submit', `user:${userId}`, { userId, resourceType: 'guard_movement' })
  if (!limit.allowed) return refusal(limit)
  const reservation = Object.freeze({ userId }) as unknown as MovementQuotaReservation
  live.add(reservation)
  return { ok: true, reservation }
}

/** submitMovement's quota step: redeems a valid reservation (no new token), otherwise gates exactly as before. */
export async function gateMovementSubmit(userId: string, reservation?: unknown): Promise<QuotaResult> {
  if (typeof reservation === 'object' && reservation !== null && live.has(reservation)) {
    live.delete(reservation) // single use, whoever presents it
    if ((reservation as { userId?: unknown }).userId === userId) return { ok: true }
  }
  const limit = await gate('movement_submit', `user:${userId}`, { userId, resourceType: 'guard_movement' })
  if (!limit.allowed) return refusal(limit)
  return { ok: true }
}

/**
 * A filing that ends in gm_submit_movement spends its token INSIDE that function, after submitMovement's server-side uploads, and a refusal there cannot
 * take a stored object back (R2-B4). This looks at the bucket WITHOUT spending, so a spent quota is refused before anything is uploaded; the function
 * still consumes (and can still refuse) at the filing, so a filing is counted exactly once.
 */
export async function checkMovementQuotaBeforeUpload(userId: string): Promise<QuotaResult> {
  const { limit, windowSeconds } = RATE_LIMITS.movement_submit
  const peek = await peekRateLimit({ key: `movement_submit:user:${userId}`, limit, windowSeconds })
  if (!peek.allowed) return refusal(peek)
  return { ok: true }
}
