// lib/datetime/clock-offset-storage.ts
//
// The last CONFIRMED server-minus-device clock offset (from app/api/time, see today-context.tsx), kept on the device so a
// phone that is offline can still tell what day it is: `Date.now() + offset` is the server's clock without a round trip.
// The rule (owned by <TodayProvider>): a daily measurement. EVERY successful server confirm stores its offset, whatever its
// size, with the time it was confirmed (a few minutes matter at PHT midnight, so no "fine" threshold applies here). Only a
// successful confirm writes it: no page anchor ever writes or removes a valid stored value, since a cached offline shell can
// agree with a wrong clock by coincidence. A device confirms again when the stored measurement is missing or older than
// CLOCK_OFFSET_REFRESH_MS (on top of the skew-triggered confirms), so a fine clock pays at most one round trip a day. A full
// page load with no storage (blocked or full) still confirms once: nothing is stored, so "missing" is due at every load, and
// within one page life a successful confirm under a day old (wall and monotonic clocks agreeing) stands in for the stored one.
// A fresh stored offset of 'warn' size that a fine-reading anchor contradicts (the phone clock was corrected since) is settled
// by a confirm at once and ignored by useShellFreshToday() meanwhile. Read by useShellFreshToday().
//
// A stored offset of 'warn' size (|offset| > SKEW_WARN_MS, lib/datetime/skew.ts) lives only CLOCK_OFFSET_LARGE_MAX_AGE_MS (a
// week), a small one CLOCK_OFFSET_MAX_AGE_MS (30 days). A phone clock that was corrected while offline cannot be told apart
// from one that is still wrong, so a large stored correction is believed for at most a week; a small one does little harm.
//
// This is a property of the DEVICE clock, not of the signed-in user, so it carries no account data and is not cleared at
// sign-out. Storage is a convenience only (lib/safe-storage never throws): with none, the offset is simply unknown (0).

import { readStorage, writeStorage } from '@/lib/safe-storage'
import { skewSeverity } from '@/lib/datetime/skew'

export const CLOCK_OFFSET_STORAGE_KEY = 'ew:clock-offset:v1'

/** A stored small offset older than this is ignored: the device clock may have been corrected or drifted since. */
export const CLOCK_OFFSET_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** A stored offset of 'warn' size (skewSeverity) is ignored after this: a clock corrected while offline looks like one still wrong. */
export const CLOCK_OFFSET_LARGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** A stored offset beyond this magnitude is corrupt (a real phone clock is never a year out): ignored on read. */
export const CLOCK_OFFSET_MAX_ABS_MS = 400 * 24 * 60 * 60 * 1000

/** A stored measurement older than this (or none) is due for a new confirm: at most one extra round trip a day. */
export const CLOCK_OFFSET_REFRESH_MS = 24 * 60 * 60 * 1000

/** Remember a confirmed offset. `nowMs` is the device clock at the moment of the confirm (passed in: no clock read here). */
export function persistClockOffset(offsetMs: number, nowMs: number): void {
  if (!Number.isFinite(offsetMs) || !Number.isFinite(nowMs)) return
  writeStorage(CLOCK_OFFSET_STORAGE_KEY, JSON.stringify({ offsetMs, confirmedAt: nowMs }))
}

type StoredClockOffset = { offsetMs: number; confirmedAt: number }

function readStored(nowMs: number): StoredClockOffset | null {
  const raw = readStorage(CLOCK_OFFSET_STORAGE_KEY)
  if (raw == null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { offsetMs, confirmedAt } = parsed as { offsetMs?: unknown; confirmedAt?: unknown }
    if (typeof offsetMs !== 'number' || typeof confirmedAt !== 'number') return null
    if (!Number.isFinite(offsetMs) || !Number.isFinite(confirmedAt)) return null
    if (Math.abs(offsetMs) > CLOCK_OFFSET_MAX_ABS_MS) return null
    const age = nowMs - confirmedAt
    const maxAge = skewSeverity(offsetMs) === 'warn' ? CLOCK_OFFSET_LARGE_MAX_AGE_MS : CLOCK_OFFSET_MAX_AGE_MS
    if (age < 0 || age > maxAge) return null
    return { offsetMs, confirmedAt }
  } catch {
    return null
  }
}

/**
 * The stored offset, or null when none / unreadable / malformed / from the future (the device clock was moved back since) /
 * older than its max age (CLOCK_OFFSET_MAX_AGE_MS, or CLOCK_OFFSET_LARGE_MAX_AGE_MS for a 'warn'-size offset) / implausibly large (CLOCK_OFFSET_MAX_ABS_MS). `nowMs` is the current device clock, passed in by the caller's effect.
 */
export function readPersistedClockOffset(nowMs: number): number | null {
  return readStored(nowMs)?.offsetMs ?? null
}

/** True when there is no usable stored measurement or it is older than CLOCK_OFFSET_REFRESH_MS: a confirm is due. */
export function clockOffsetRefreshDue(nowMs: number): boolean {
  const stored = readStored(nowMs)
  return stored == null || nowMs - stored.confirmedAt >= CLOCK_OFFSET_REFRESH_MS
}
