// lib/soundoff/day-off-rule.ts
//
// One active day-off per person per Asia/Manila day, enforced by partial
// unique indexes (migration 20260928190000). The submit actions already check
// first; the index is what makes it true under double taps, offline replays,
// the legacy SA form and admin tools. A write refused by it must never read as
// a success (the guard action once treated EVERY 23505 as "already saved") nor
// surface a raw Postgres message.

export const ONE_DAY_OFF_INDEX_SUFFIX = '_one_day_off_per_pht_day'

export const ONE_DAY_OFF_MESSAGE =
  'A day-off is already filed for this day (Manila time). Open that one instead of filing another.'

/** True when a write was refused by the one-day-off-per-day index. PostgREST
 *  puts the index name in `message` and the key in `details`. */
export function isOneDayOffViolation(error: unknown): boolean {
  const e = error as { code?: string; message?: string; details?: string } | null
  if (!e || e.code !== '23505') return false
  return `${e.message ?? ''} ${e.details ?? ''}`.toLowerCase().includes(ONE_DAY_OFF_INDEX_SUFFIX)
}
