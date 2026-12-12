// lib/datetime/skew.ts
//
// Pure helpers for the clock-skew banner (PR5 of the clock follow-ups
// backlog). A device clock off by more than a few minutes writes wrong
// sound-off / DTR timestamps and wrong `date_submitted` defaults (the same
// failure class lib/datetime/today-context.tsx guards against for the PHT
// calendar DAY — this module is about the clock's ABSOLUTE accuracy).
//
// MEASUREMENT. A single-trip `nowMs` from a server render (or a bfcache
// replay of one) is NOT trustworthy evidence of skew — it can be stale by the
// time the device reads it. `confirmOffsetMs` uses the RTT-midpoint trick
// instead: the device stamps `t0` right before firing a request to
// /api/time, the server stamps its own clock when it handles it, and the
// device stamps `t1` right after the response lands. The server's instant is
// assumed to have happened at the midpoint of the round trip, so the two
// network hops' latencies cancel out (to first order — see NTP's algorithm,
// which this is a simplified one-shot version of).
//
// All three exports here are pure and side-effect-free on purpose: no clock
// reads, no fetches. The impure parts (firing the fetch, deciding WHEN to
// confirm) live in lib/datetime/today-context.tsx.

/** Absolute offset beyond which the banner shows. 5 minutes. */
export const SKEW_WARN_MS = 300_000

export type SkewSeverity = 'ok' | 'warn'

/** Coarse bucket for Sentry correlation (lib/monitoring/clock-skew-tag.ts) —
 *  never a free-form number, so it stays a low-cardinality tag. */
export type SkewBucket = '<1m' | '1-5m' | '5-60m' | '>1h'

export type SkewDirection = 'ahead' | 'behind'

const ONE_MINUTE_MS = 60_000
const ONE_HOUR_MS = 3_600_000
const ONE_DAY_MS = 86_400_000

/**
 * Server time minus device time, estimated from a single request/response
 * round trip.
 *
 * @param t0 device `Date.now()` immediately before firing the request
 * @param t1 device `Date.now()` immediately after the response arrived
 * @param serverNowMs the server's own `Date.now()` from the response body
 */
export function confirmOffsetMs({
  t0,
  t1,
  serverNowMs,
}: {
  t0: number
  t1: number
  serverNowMs: number
}): number {
  const deviceMidpoint = (t0 + t1) / 2
  return serverNowMs - deviceMidpoint
}

/** `'warn'` once the device clock is confirmed more than 5 minutes off. The
 *  comparison is strict (`>`) so exactly 300_000ms is still `'ok'`. */
export function skewSeverity(offsetMs: number): SkewSeverity {
  return Math.abs(offsetMs) > SKEW_WARN_MS ? 'warn' : 'ok'
}

/** `'behind'` when the device clock reads earlier than the server's (a
 *  positive offset — server minus device); `'ahead'` otherwise. Zero is
 *  reported as `'behind'` arbitrarily — callers never show a direction for a
 *  zero offset in practice (skewSeverity would already be `'ok'`). */
export function skewDirection(offsetMs: number): SkewDirection {
  return offsetMs < 0 ? 'ahead' : 'behind'
}

/** Low-cardinality bucket of `|offsetMs|`, for a Sentry tag. */
export function skewBucket(offsetMs: number): SkewBucket {
  const abs = Math.abs(offsetMs)
  if (abs < ONE_MINUTE_MS) return '<1m'
  if (abs < SKEW_WARN_MS) return '1-5m'
  if (abs < ONE_HOUR_MS) return '5-60m'
  return '>1h'
}

/**
 * Human-readable duration for `|offsetMs|` — the bolded part of the banner
 * copy ("This device's clock is **10 min behind**"). Minutes under an hour,
 * "H h M min" (minutes omitted when exactly on the hour) under a day, "N
 * days" at a day or more.
 */
export function formatSkewDuration(absOffsetMs: number): string {
  const abs = Math.abs(absOffsetMs)
  if (abs < ONE_HOUR_MS) {
    const minutes = Math.max(1, Math.round(abs / ONE_MINUTE_MS))
    return `${minutes} min`
  }
  if (abs < ONE_DAY_MS) {
    const hours = Math.floor(abs / ONE_HOUR_MS)
    const minutes = Math.round((abs - hours * ONE_HOUR_MS) / ONE_MINUTE_MS)
    return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`
  }
  const days = Math.max(1, Math.round(abs / ONE_DAY_MS))
  return `${days} day${days === 1 ? '' : 's'}`
}

/** The two pieces the banner needs: "10 min" + "behind". */
export function formatSkewMessage(offsetMs: number): { duration: string; direction: SkewDirection } {
  return { duration: formatSkewDuration(offsetMs), direction: skewDirection(offsetMs) }
}
