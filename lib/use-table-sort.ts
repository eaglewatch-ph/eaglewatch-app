'use client'

// Shared "remember my column sort" hook for client-side list surfaces.
//
// SSR-safe the same way `useTableView` is: the initial value is always `null`
// (the surface's own default order) so the server render and the first client
// render agree, and the saved choice is applied after mount. The value is
// persisted per `storageKey`, so sibling tables on one page remember
// independently.
//
// Consumers that sort SERVER-side should keep using `?sort=key:dir` in the URL
// (see `lib/queue-page/sort`) — that survives a reload AND is shareable, which
// localStorage is not. This hook is for surfaces that sort a fully in-memory
// row set, where there is no server query to parameterise.

import { useState, useEffect, useCallback } from 'react'
import { parseSort, type SortState } from '@/lib/queue-page/sort'

export function useTableSort(
  storageKey: string,
  /** Rejects keys this surface can't actually sort by. Without it, a stored key
   *  from an older column set (or hand-edited storage) would restore a sort no
   *  header reflects — the "sortable but inert" state, arrived at from the
   *  other direction. */
  isValidKey: (key: string) => boolean,
): [SortState, (next: SortState) => void] {
  const [sort, setSort] = useState<SortState>(null)

  useEffect(() => {
    try {
      const raw = localStorage.getItem(storageKey)
      if (!raw) return
      const parsed = parseSort(raw)
      if (parsed && isValidKey(parsed.key)) setSort(parsed)
      // Stale or malformed — drop it rather than leave it to fail every load.
      else localStorage.removeItem(storageKey)
    } catch {
      /* localStorage unavailable (private mode) — keep the default order */
    }
    // `isValidKey` is deliberately not a dependency: callers build it inline
    // from their column config, so including it would re-read storage on every
    // render and stomp the user's in-session sort.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey])

  const change = useCallback((next: SortState) => {
    setSort(next)
    try {
      if (next) localStorage.setItem(storageKey, `${next.key}:${next.dir}`)
      else localStorage.removeItem(storageKey)
    } catch {
      /* ignore persistence failures (private mode, quota) */
    }
  }, [storageKey])

  return [sort, change]
}
