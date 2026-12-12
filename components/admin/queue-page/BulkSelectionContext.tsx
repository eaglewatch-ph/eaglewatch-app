// components/admin/queue-page/BulkSelectionContext.tsx
'use client'

// Generic bulk-selection context for the shared queue-page shell.
//
// Two selection modes:
//  - ids-mode (default): a {id → kind} map of explicitly-picked rows. This is
//    the legacy behavior; every method behaves exactly as before.
//  - filter-mode: "everything matching the current filter is selected" —
//    backed by an opaque SerializedFilter + an excludedIds set for
//    select-all-then-untick. Entered via enterFilterMode (the
//    SelectAllMatchingBanner) and committed as {mode:'filter', filter,
//    excludedIds} so the server re-resolves the set (never an N-UUID array).
//
// Mode-awareness lives HERE so StatusSection's per-row checkbox + per-section
// select-all keep calling isSelected/toggle/setMany unchanged.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildBulkSelection,
  effectiveSelectionCount,
  type BulkSelection,
  type SerializedFilter,
} from './bulk-selection'

type SelectionMap = Record<string, string>   // id → kind

export type FilterMode = {
  filter: SerializedFilter
  totalMatching: number
  filterSummary: string
  noun?: string
  /** The page's membership key when select-all was entered (see SelectAllMatchingConfig.membershipKey). The shell
   *  clears the selection when the live key stops matching it. Absent → key-sorted JSON of `filter`. */
  membershipKey?: string
}

type BulkSelectionContextValue = {
  bulkMode: boolean
  // ids-mode surface (unchanged)
  selected: SelectionMap
  isSelected: (id: string) => boolean
  toggle: (id: string, kind: string) => void
  setMany: (entries: Array<{ id: string; kind: string }>, on: boolean) => void
  clear: () => void
  count: number
  kinds: string[]
  ids: string[]
  // filter-mode surface (new)
  selectionMode: 'ids' | 'filter'
  filterMode: FilterMode | null
  excludedIds: string[]
  isExcluded: (id: string) => boolean
  enterFilterMode: (m: FilterMode) => void
  exitFilterMode: () => void
  effectiveCount: number
  buildSelection: () => BulkSelection
}

const Ctx = createContext<BulkSelectionContextValue | null>(null)

export function BulkSelectionProvider({
  bulkMode,
  children,
}: {
  bulkMode: boolean
  children: React.ReactNode
}) {
  const [selected, setSelected] = useState<SelectionMap>({})
  const [filterMode, setFilterMode] = useState<FilterMode | null>(null)
  const [excluded, setExcluded] = useState<Record<string, true>>({})

  // toggle/setMany branch on the current mode. Reading it from a ref (mirrored
  // each render) keeps each updater PURE — it touches only its own state slice.
  // The previous version called setSelected/setExcluded as a SIDE EFFECT inside
  // a setFilterMode updater; React StrictMode (dev) double-invokes updaters to
  // check purity, which ran the nested setState twice → a single click toggled
  // selection twice → net no-op (row checkboxes wouldn't tick in dev). Prod
  // (no StrictMode) happened to work, masking the impurity.
  const filterModeRef = useRef(filterMode)
  filterModeRef.current = filterMode

  const toggle = useCallback((id: string, kind: string) => {
    if (filterModeRef.current) {
      // filter-mode: toggling flips exclusion membership
      setExcluded((prev) => {
        if (Object.hasOwn(prev, id)) {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { [id]: _drop, ...rest } = prev
          return rest
        }
        return { ...prev, [id]: true }
      })
    } else {
      // ids-mode: toggling adds/removes from the picked map (legacy)
      setSelected((prev) => {
        if (Object.hasOwn(prev, id)) {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { [id]: _drop, ...rest } = prev
          return rest
        }
        return { ...prev, [id]: kind }
      })
    }
  }, [])

  const setMany = useCallback(
    (entries: Array<{ id: string; kind: string }>, on: boolean) => {
      if (filterModeRef.current) {
        // filter-mode: on=true → re-include (remove from excluded);
        //              on=false → exclude (add to excluded)
        setExcluded((prev) => {
          const next = { ...prev }
          if (on) for (const e of entries) delete next[e.id]
          else for (const e of entries) next[e.id] = true
          return next
        })
      } else {
        setSelected((prev) => {
          const next = { ...prev }
          if (on) for (const e of entries) next[e.id] = e.kind
          else for (const e of entries) delete next[e.id]
          return next
        })
      }
    },
    [],
  )

  const clear = useCallback(() => {
    setSelected({})
    setExcluded({})
    setFilterMode(null)
  }, [])

  // Leaving select mode ("Done selecting") drops the selection — ids AND
  // filter-mode — so the old ticks and the bulk bar's old count don't come back
  // the next time Select is pressed. Only the true → false edge; the initial
  // render (and pages that hold bulkMode false) never clears.
  const wasBulkMode = useRef(bulkMode)
  useEffect(() => {
    if (wasBulkMode.current && !bulkMode) clear()
    wasBulkMode.current = bulkMode
  }, [bulkMode, clear])

  const enterFilterMode = useCallback((m: FilterMode) => {
    setExcluded({})
    setFilterMode(m)
  }, [])

  const exitFilterMode = useCallback(() => {
    setExcluded({})
    setFilterMode(null)
  }, [])

  const value = useMemo<BulkSelectionContextValue>(() => {
    const idsArr = Object.keys(selected)
    const kinds = Array.from(new Set(Object.values(selected)))
    const excludedIds = Object.keys(excluded)
    const inFilter = filterMode !== null
    const isExcluded = (id: string) => Object.hasOwn(excluded, id)
    const isSelected = (id: string) =>
      inFilter ? !isExcluded(id) : Object.hasOwn(selected, id)
    const effectiveCount = effectiveSelectionCount({
      mode: inFilter ? 'filter' : 'ids',
      ids: idsArr,
      totalMatching: filterMode?.totalMatching ?? 0,
      excludedIds,
    })
    const buildSelection = (): BulkSelection =>
      buildBulkSelection({
        mode: inFilter ? 'filter' : 'ids',
        ids: idsArr,
        filter: filterMode?.filter ?? {},
        excludedIds,
      })
    return {
      bulkMode, selected, isSelected, toggle, setMany, clear,
      count: idsArr.length, kinds, ids: idsArr,
      selectionMode: inFilter ? 'filter' : 'ids',
      filterMode, excludedIds, isExcluded,
      enterFilterMode, exitFilterMode, effectiveCount, buildSelection,
    }
  }, [bulkMode, selected, excluded, filterMode, toggle, setMany, clear, enterFilterMode, exitFilterMode])

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useBulkSelection(): BulkSelectionContextValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useBulkSelection must be used inside BulkSelectionProvider')
  return v
}
