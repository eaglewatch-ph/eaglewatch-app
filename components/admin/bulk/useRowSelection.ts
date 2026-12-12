// components/admin/bulk/useRowSelection.ts
'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { rangeBetween } from '@/lib/ui/row-selection'

export type RowSelection = {
  selected: Set<string>
  ids: string[]
  count: number
  isSelected: (id: string) => boolean
  toggle: (id: string, opts?: { shift?: boolean }) => void
  togglePage: (ids: string[], checked: boolean) => void
  setAll: (ids: string[]) => void
  clear: () => void
  /** Additive: the NEXT membership reset keeps these ids (those still in the new row set)
   *  instead of emptying the selection. One-shot, and dropped by the next
   *  toggle/togglePage/setAll/clear, so a stale keep can never re-tick rows later.
   *  Call it AFTER setAll (setAll drops it). */
  keepOnNextReset: (ids: string[]) => void
  /** Drops a pending keepOnNextReset without touching the selection. For a caller whose refresh
   *  landed with the row set unchanged (no reset ever consumed the keep), so the keep cannot
   *  outlive its operation and swallow a LATER, unrelated reset. */
  dropKeep: () => void
  allOnPageSelected: boolean
  someOnPageSelected: boolean
}

/**
 * Selection state for a single list/section. `orderedIds` is the current
 * page's (or section's) row ids: it drives page select-all and the reset that
 * clears the selection whenever the row SET changes (pagination, filter, or a
 * server refresh). A pure re-sort of the same rows keeps the selection.
 * `rangeOrder` is the on-screen order for shift-click ranges, for callers whose
 * table sorts internally (IncidentTable onOrderChange). It defaults to `orderedIds`.
 *
 * `opts.keepOnMembershipChange` (opt-in, stateless): a membership reset keeps the ticks of rows
 * that are still present (plus any pending keepOnNextReset ids that are present) instead of
 * emptying the selection, so a refresh cannot wipe ticks the user made on rows still on screen.
 * Without it the reset empties the selection, as before.
 */
export function useRowSelection(
  orderedIds: string[],
  rangeOrder?: string[],
  opts?: { keepOnMembershipChange?: boolean },
): RowSelection {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const anchorRef = useRef<string | null>(null)
  // Latest on-screen order in a ref so callbacks read fresh values without re-binding.
  const rangeRef = useRef(rangeOrder ?? orderedIds)
  rangeRef.current = rangeOrder ?? orderedIds

  // Reset whenever the row set changes by membership: not identity, and not order.
  const idsRef = useRef(orderedIds)
  idsRef.current = orderedIds
  const keepRef = useRef<Set<string> | null>(null)
  const keepAcrossRef = useRef(opts?.keepOnMembershipChange ?? false)
  keepAcrossRef.current = opts?.keepOnMembershipChange ?? false
  const key = [...orderedIds].sort().join('|')
  useEffect(() => {
    const keep = keepRef.current
    keepRef.current = null
    if (keepAcrossRef.current) {
      // Functional updater: reads the latest ticks, so one made between render and effect is kept.
      const present = new Set(idsRef.current)
      setSelected((prev) => new Set([...prev, ...(keep ?? [])].filter((id) => present.has(id))))
    } else if (keep) {
      const present = new Set(idsRef.current)
      setSelected(new Set([...keep].filter((id) => present.has(id))))
    } else {
      setSelected(new Set())
    }
    anchorRef.current = null
  }, [key])

  const toggle = useCallback((id: string, opts?: { shift?: boolean }) => {
    keepRef.current = null
    const page = rangeRef.current
    // Capture anchor before the setSelected call — the ref may be mutated
    // by the time React invokes the updater function.
    const anchor = anchorRef.current
    setSelected((prev) => {
      const next = new Set(prev)
      if (opts?.shift && anchor && page.includes(anchor) && page.includes(id)) {
        for (const rid of rangeBetween(page, anchor, id)) next.add(rid)
      } else if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
    anchorRef.current = id
  }, [])

  const togglePage = useCallback((ids: string[], checked: boolean) => {
    keepRef.current = null
    setSelected((prev) => {
      const next = new Set(prev)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }, [])

  const setAll = useCallback((ids: string[]) => { keepRef.current = null; setSelected(new Set(ids)) }, [])
  const clear = useCallback(() => { keepRef.current = null; setSelected(new Set()); anchorRef.current = null }, [])
  const keepOnNextReset = useCallback((ids: string[]) => { keepRef.current = new Set(ids) }, [])
  const dropKeep = useCallback(() => { keepRef.current = null }, [])

  const allOnPageSelected = orderedIds.length > 0 && orderedIds.every((id) => selected.has(id))
  const someOnPageSelected = orderedIds.some((id) => selected.has(id)) && !allOnPageSelected

  return {
    selected,
    ids: Array.from(selected),
    count: selected.size,
    isSelected: (id) => selected.has(id),
    toggle,
    togglePage,
    setAll,
    clear,
    keepOnNextReset,
    dropKeep,
    allOnPageSelected,
    someOnPageSelected,
  }
}
