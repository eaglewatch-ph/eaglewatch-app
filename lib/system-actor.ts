// The non-login "system" actor seeded for cron-filed writes that have no human
// to attribute (migration 20260606210000_seed_system_actor.sql) — the AWOL
// auto-flip, stale-leave auto-close, and augmentation auto-complete crons all
// stamp it. Movement/audit rows FK auth.users at this id, so the account must
// never be deleted or mutated; Manage Users hides it and the account-mutation
// gate refuses it. Client-safe module: constants only, no server deps.
export const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-0000000005a5'

export const SYSTEM_ACTOR_EMAIL = 'system@eaglewatch.internal'

// Postgres reads a uuid in upper case, in braces, or with hyphens omitted as the same id, so compare the bare hex digits.
const SYSTEM_ACTOR_HEX = SYSTEM_ACTOR_ID.replace(/-/g, '')

export function isSystemActor(userId: string | null | undefined): boolean {
  return typeof userId === 'string' && userId.toLowerCase().replace(/[{}-]/g, '') === SYSTEM_ACTOR_HEX
}
