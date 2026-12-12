'use client'

import { useMemo, useState } from 'react'

export type SortDirection = 'asc' | 'desc'
export type SortGetter<T> = (row: T) => string | number | null | undefined
export type SortGetters<T> = Record<string, SortGetter<T>>

export type SortState = { key: string; dir: SortDirection } | null

// Tri-state header sort: idle → asc → desc → idle. Hook owns sort state and
// returns a sorted view of `rows`. `getters` is keyed by column id and maps
// each row to a comparable value (null/undefined sort to the end).
export function useTableSort<T>(rows: T[], getters: SortGetters<T>, initialSort: SortState = null) {
  const [state, setState] = useState<SortState>(initialSort)

  function toggle(key: string) {
    setState((cur) =>
      !cur || cur.key !== key
        ? { key, dir: 'asc' }
        : cur.dir === 'asc'
          ? { key, dir: 'desc' }
          : null,
    )
  }

  const sorted = useMemo(() => {
    if (!state) return rows
    const getter = getters[state.key]
    if (!getter) return rows
    const dir = state.dir === 'asc' ? 1 : -1
    const arr = [...rows]
    arr.sort((a, b) => {
      const av = getter(a)
      const bv = getter(b)
      const aMissing = av === null || av === undefined || av === ''
      const bMissing = bv === null || bv === undefined || bv === ''
      if (aMissing && bMissing) return 0
      if (aMissing) return 1
      if (bMissing) return -1
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir
      return String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' }) * dir
    })
    return arr
  }, [rows, state, getters])

  // `setSort` is for surfaces that also expose a non-tri-state control — the
  // 201 Files tab's mobile "Sort" <select> picks a (key, dir) pair outright
  // rather than cycling. Headers still go through `toggle`.
  return { rows: sorted, state, toggle, setSort: setState }
}

export function sortIndicator(state: SortState, key: string): string {
  if (!state || state.key !== key) return ''
  return state.dir === 'asc' ? ' ↑' : ' ↓'
}
