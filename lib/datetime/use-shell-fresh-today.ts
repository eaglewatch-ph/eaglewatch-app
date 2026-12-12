'use client'

// lib/datetime/use-shell-fresh-today.ts
//
// A form's default date, corrected for a shell that was SAVED OFFLINE.
//
// WHY. The service worker serves the form shell rendered at the phone's last online visit (or warmed by
// lib/offline/warm-shells.ts). A server `today` baked into that HTML is the day it was rendered: a phone last online on the
// 15th that opens the form offline on the 17th would default to the 15th. The first render must still be exactly that server
// value (SSR and hydration agree, and invariant #5 forbids reading the clock in render), so the correction happens in an
// effect after mount: the device clock plus the last CONFIRMED offset (today-context.tsx persists it, see
// clock-offset-storage.ts) is the server's clock, and when that is at least an hour past the instant the shell was rendered
// the shell is stale and the corrected day is used instead.
//
// The form is told which clock set the date (#2273, #2275): basis 'stored' when the moved date rests on a stored offset of 'warn'
// size (the phone's last online check, no live confirm), 'phone' for any other offset; clockChanged when a stored 'warn'
// offset is contradicted by a fine-reading anchor (the phone clock was changed since that check).
//
// Forward only: a corrected day that is not later than the server's never replaces it. A live offset from the provider takes
// over from the stored one as soon as it exists: a fresh online page reads as "not stale" and the server date comes back.

import { useEffect, useState } from 'react'
import { phtDateOf } from '@/lib/datetime/pht'
import { readPersistedClockOffset } from '@/lib/datetime/clock-offset-storage'
import { skewSeverity } from '@/lib/datetime/skew'
import { useConfirmedClockSkewMs, useServerClockOffsetMs } from '@/lib/datetime/today-context'

/** The shell counts as stale once the (corrected) clock is this far past the instant it was rendered. */
export const STALE_SHELL_MS = 60 * 60 * 1000

/** What the pure core decides: the date, and whether it was moved off the server's. */
export type ShellFreshDate = { today: string; fromDeviceClock: boolean }

/** What the hook adds for the form's note. basis: null when the date was not moved. */
export type ShellFreshToday = ShellFreshDate & {
  basis: 'phone' | 'stored' | null
  clockChanged: boolean
}

/** Pure core: all four inputs are passed in, nothing reads the clock. */
export function shellFreshToday(args: {
  serverToday: string
  serverNowMs: number
  deviceNowMs: number
  offsetMs: number
}): ShellFreshDate {
  const { serverToday, serverNowMs, deviceNowMs, offsetMs } = args
  const correctedNow = deviceNowMs + offsetMs
  if (!Number.isFinite(correctedNow) || correctedNow - serverNowMs < STALE_SHELL_MS) return { today: serverToday, fromDeviceClock: false }
  const corrected = new Date(correctedNow)
  if (Number.isNaN(corrected.getTime())) return { today: serverToday, fromDeviceClock: false } // beyond the Date range
  const day = phtDateOf(corrected.toISOString())
  // ISO dates compare as strings. Never move earlier than what the server rendered.
  return day > serverToday ? { today: day, fromDeviceClock: true } : { today: serverToday, fromDeviceClock: false }
}

/**
 * @param serverToday the PHT date the server rendered (the first render returns exactly this)
 * @param serverNowMs the server's clock at that render (`getRequestNow()`); `null` turns the correction off
 */
export function useShellFreshToday({ serverToday, serverNowMs }: { serverToday: string; serverNowMs: number | null }): ShellFreshToday {
  // `forToday`: the serverToday the effect last ran for, so nothing computed for an earlier one is ever returned.
  const [fresh, setFresh] = useState<ShellFreshToday & { forToday: string }>({ ...serverValue(serverToday), forToday: serverToday })
  const best = useServerClockOffsetMs()
  const confirmed = useConfirmedClockSkewMs()

  useEffect(() => {
    if (serverNowMs == null) {
      setFresh({ ...serverValue(serverToday), forToday: serverToday })
      return
    }
    const deviceNowMs = Date.now()
    // A live CONFIRM wins. Without one, the offset persisted by the last confirm (any size) is preferred over an
    // unconfirmed anchor: an offline shell carries a stale nowMs that a behind clock can match by coincidence. The one
    // exception is a contradiction: an anchor that reads fine against a stored offset of 'warn' size means the phone clock
    // was probably corrected since that confirm, so the anchor is used for this open (the provider settles it with a confirm).
    // With nothing stored, an anchor that reads fine is used, else 0. Residual tolerance: a stored offset under 5 min that
    // is out of date (a small correction the same day) is believed until the next daily confirm.
    const anchorFine = best != null && skewSeverity(best) === 'ok'
    const stored = readPersistedClockOffset(deviceNowMs)
    const contradicted = confirmed == null && anchorFine && stored != null && skewSeverity(stored) === 'warn'
    const offsetMs = confirmed ?? (contradicted ? best : (stored ?? (anchorFine ? best : 0)))
    const core = shellFreshToday({ serverToday, serverNowMs, deviceNowMs, offsetMs })
    // The stored value decided the date only when no confirm ran, the anchor did not override it, and it is of 'warn' size.
    const usedStoredWarn = confirmed == null && !contradicted && stored != null && skewSeverity(stored) === 'warn'
    const next = {
      ...core,
      basis: core.fromDeviceClock ? (usedStoredWarn ? 'stored' : 'phone') : null,
      clockChanged: contradicted,
      forToday: serverToday,
    } as const
    setFresh((prev) => (
      prev.forToday === next.forToday && prev.today === next.today && prev.fromDeviceClock === next.fromDeviceClock &&
      prev.basis === next.basis && prev.clockChanged === next.clockChanged
        ? prev
        : next
    ))
  }, [serverToday, serverNowMs, best, confirmed])

  // Until the effect has run for THIS serverToday (a router.refresh hands a new one), the server value stands.
  return fresh.forToday === serverToday ? fresh : serverValue(serverToday)
}

/** The amber note a form shows under its date field (shown only while the user has not edited the date), or null for none. */
export function shellFreshNote(fresh: Pick<ShellFreshToday, 'basis' | 'clockChanged'>): string | null {
  if (fresh.clockChanged) return "This phone's clock changed since it last checked the time online. Check the date."
  if (fresh.basis === 'stored') return "Date set from this phone's last time check online (its clock was off then). Check it."
  if (fresh.basis === 'phone') return "Date set from this phone's clock (this page was saved offline). Check it."
  return null
}

function serverValue(serverToday: string): ShellFreshToday {
  return { today: serverToday, fromDeviceClock: false, basis: null, clockChanged: false }
}
