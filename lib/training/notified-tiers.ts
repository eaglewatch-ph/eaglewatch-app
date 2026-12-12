// Shared dedup-array helpers for the two training sweeps (training_enrollments.stuck_notified_days,
// training_module_completions.refresher_notified_tiers). Tiers are always positive, so NEGATIVE values are
// free to carry per-leg progress markers: the classifiers look for the positive tier only, so the hit
// stays due and the next run retries just what is still owed. Same idea as post-inspections
// `pending_emailed`, without a new column.
//
//   -tier            "supervisor email accepted, inbox copy still missing": the next run retries only the
//                    inbox leg (restrictChannels ['in_app']) instead of re-emailing.
//   -(10000 + tier)  "the OTHER legs (admin broadcast / the guard's own notice) went out for this tier,
//                    the supervisor copy is still owed": the next run retries only the supervisor leg, so
//                    a supervisor lookup that keeps failing cannot hold back, or repeat, the other legs (#2520).
//   -(20000 + tier)  "the guard's own notice went out, the admin broadcast is still owed" (stuck sweep): a failing
//                    admin leg never repeats, or holds back, the guard notice (#3046).
//   -(25000 + tier)  "admin email accepted, admin inbox copy missing": the next run retries the admin broadcast
//                    with restrictChannels ['in_app'] so admins are not re-emailed (#2235 contract, #3046).
//   -(30000 + tier)  "supervisor copy delivered, admin broadcast still owed": the next run skips the supervisor
//                    leg so supervisors are not re-notified (#3046).
//
// refresher_notified_tiers is a smallint[] (max 32767), so the offsets stay small (every offset + 365 < 32767); tiers are
// day thresholds (<= 365) or 1/2, far below the smallest offset, so no marker collides with another or a tier.

export const emailedMarker = (tier: number): number => -tier

export const isEmailed = (arr: readonly number[], tier: number): boolean => arr.includes(emailedMarker(tier))

/** Record "email accepted, inbox copy missing" for this tier (idempotent). */
export function withEmailed(arr: readonly number[], tier: number): number[] {
  return Array.from(new Set([...arr, emailedMarker(tier)]))
}

const OTHERS_OFFSET = 10_000
export const othersMarker = (tier: number): number => -(OTHERS_OFFSET + tier)

export const isOthersNotified = (arr: readonly number[], tier: number): boolean => arr.includes(othersMarker(tier))

const GUARD_OFFSET = 20_000
export const guardMarker = (tier: number): number => -(GUARD_OFFSET + tier)

export const isGuardNotified = (arr: readonly number[], tier: number): boolean => arr.includes(guardMarker(tier))

/** Record "the guard's own notice went out, admin broadcast still owed" for this tier (idempotent). */
export function withGuardNotified(arr: readonly number[], tier: number): number[] {
  return Array.from(new Set([...arr, guardMarker(tier)]))
}

const ADMIN_EMAILED_OFFSET = 25_000
export const adminEmailedMarker = (tier: number): number => -(ADMIN_EMAILED_OFFSET + tier)

export const isAdminEmailed = (arr: readonly number[], tier: number): boolean => arr.includes(adminEmailedMarker(tier))

/** Record "admin email accepted, admin inbox copy missing" for this tier (idempotent). */
export function withAdminEmailed(arr: readonly number[], tier: number): number[] {
  return Array.from(new Set([...arr, adminEmailedMarker(tier)]))
}

const SUPERVISOR_DELIVERED_OFFSET = 30_000
export const supervisorDeliveredMarker = (tier: number): number => -(SUPERVISOR_DELIVERED_OFFSET + tier)

export const isSupervisorDelivered = (arr: readonly number[], tier: number): boolean => arr.includes(supervisorDeliveredMarker(tier))

/** Record "supervisor copy delivered, admin broadcast still owed" for this tier (idempotent). Drops the -tier marker: it only says the inbox copy is missing. */
export function withSupervisorDelivered(arr: readonly number[], tier: number): number[] {
  return Array.from(new Set([...arr.filter((t) => t !== emailedMarker(tier)), supervisorDeliveredMarker(tier)]))
}

/** Record "other legs sent, supervisor copy still owed" for this tier (idempotent). The admin and guard progress markers are
 *  subsumed by it, so they are dropped. */
export function withOthersNotified(arr: readonly number[], tier: number): number[] {
  return Array.from(new Set([...arr.filter((t) => t !== guardMarker(tier) && t !== adminEmailedMarker(tier)), othersMarker(tier)]))
}

/** Stamp the tier as delivered and drop all of its pending markers. */
export function withDelivered(arr: readonly number[], tier: number): number[] {
  const pending = new Set([
    emailedMarker(tier), othersMarker(tier), guardMarker(tier), adminEmailedMarker(tier), supervisorDeliveredMarker(tier),
  ])
  return Array.from(new Set([...arr.filter((t) => !pending.has(t)), tier]))
}

/** Postgres array literal for a PostgREST filter: postgrest-js does not serialize a JS array in `.eq()`. The sweeps use it to write a pending
 *  marker only while the stored array still equals the snapshot it was built from (both columns are NOT NULL, so no `.is(null)` case). */
export const pgArrayLiteral = (arr: readonly number[]): string => `{${arr.join(',')}}`
