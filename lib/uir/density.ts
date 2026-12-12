'use client'

import { useState, useEffect, useCallback } from 'react'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'

// Per-user row-density preference for the bespoke UIR queue table.
//
// Layering mirrors lib/uir/column-visibility.ts and QueuePageShell's density
// wiring: the global `tableDensity` Display pref provides the default (read from
// context, so server + first client render agree → no hydration mismatch), and
// a UIR-specific localStorage override is applied AFTER mount. A dedicated
// storage key (not the shell's `queue-density`) keeps the two surfaces from
// stepping on each other.

const COMPACT = 'compact'
const COMFORTABLE = 'comfortable'

/**
 * Parse a raw localStorage density string.
 * Returns `true` (compact), `false` (comfortable), or `null` when there is no
 * usable override (so the caller falls back to the global Display pref).
 */
export function parseDensityPref(raw: string | null): boolean | null {
  if (raw === COMPACT) return true
  if (raw === COMFORTABLE) return false
  return null
}

/** Serialize the boolean density to its stored string form. */
export function serializeDensityPref(dense: boolean): string {
  return dense ? COMPACT : COMFORTABLE
}

/**
 * SSR-safe hook for the UIR queue row-density toggle.
 *   - initial state = global Display pref (stable across SSR + first render)
 *   - localStorage override loaded after mount
 *   - persists on every change; try/catch for private-mode / quota errors
 */
export function useUirDensity(storageKey: string) {
  const { tableDensity } = useDisplayPrefs()
  const [dense, setDense] = useState<boolean>(tableDensity === COMPACT)

  useEffect(() => {
    try {
      const override = parseDensityPref(localStorage.getItem(storageKey))
      if (override !== null) setDense(override)
    } catch {
      /* private mode / quota — keep the global default */
    }
  }, [storageKey])

  const setDensity = useCallback(
    (next: boolean) => {
      setDense(next)
      try {
        localStorage.setItem(storageKey, serializeDensityPref(next))
      } catch {
        /* ignore persistence failures */
      }
    },
    [storageKey],
  )

  return { dense, setDensity }
}
