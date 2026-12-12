'use client'

// Client-side sort state for the tracker tabs (Out Guards / New Guards). The
// rows are all loaded on the page, so sorting is instant React state — no URL,
// no server round-trip. Persisted to localStorage so it survives a refresh
// (mirrors the per-page-size persistence already used in TrackerSection).

import { useState, useEffect } from 'react'
import type { SortState } from '@/lib/movements/sort-state'
import { cycleSort, parseStoredSort } from './sort'

export function useTrackerSort(storageKey: string): {
  sort: SortState
  onSort: (sortKey: string) => void
} {
  const [sort, setSort] = useState<SortState>(null)

  // Hydrate after mount (SSR renders the server default order, then this applies
  // any saved sort). Same pattern as the per-page-size localStorage read.
  useEffect(() => {
    try {
      setSort(parseStoredSort(localStorage.getItem(storageKey)))
    } catch { /* localStorage unavailable — stay unsorted (server default) */ }
  }, [storageKey])

  function onSort(sortKey: string) {
    setSort((cur) => {
      const next = cycleSort(cur, sortKey)
      try {
        if (next) localStorage.setItem(storageKey, JSON.stringify(next))
        else localStorage.removeItem(storageKey)
      } catch { /* ignore persistence failure */ }
      return next
    })
  }

  return { sort, onSort }
}
