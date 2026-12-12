'use client'

// Shared "how many columns" control for desktop card grids. Mirrors
// lib/use-table-view.ts: SSR-safe (initial value is constant so server and
// first client render match), saved preference loaded after mount, persisted
// per `storageKey`. Phones always render a single column regardless of this
// value (the grid base is `grid-cols-1`); this only sets the desktop count.
import { useState, useEffect, useCallback } from 'react'

export type CardCols = 1 | 2 | 3

// Literal class names — Tailwind's JIT cannot see interpolated strings, so the
// grid count must come from this static map, never `md:grid-cols-${n}`.
export const CARD_GRID_CLASS: Record<CardCols, string> = {
  1: 'md:grid-cols-1',
  2: 'md:grid-cols-2',
  3: 'md:grid-cols-3',
}

function coerce(v: string | null): CardCols | null {
  if (v === '1') return 1
  if (v === '2') return 2
  if (v === '3') return 3
  return null
}

export function useCardColumns(storageKey: string): [CardCols, (n: CardCols) => void] {
  const [cols, setCols] = useState<CardCols>(2)

  useEffect(() => {
    try {
      const saved = coerce(localStorage.getItem(storageKey))
      if (saved) setCols(saved)
    } catch {
      /* private mode / quota — keep the default */
    }
  }, [storageKey])

  const change = useCallback((n: CardCols) => {
    setCols(n)
    try {
      localStorage.setItem(storageKey, String(n))
    } catch {
      /* ignore persistence failures */
    }
  }, [storageKey])

  return [cols, change]
}
