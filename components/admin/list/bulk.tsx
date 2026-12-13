// Bulk-select glue for the Accessibility lists: the shell's own selection pieces (BulkSelectionProvider, BulkActionBar) without the shell. The page
// wraps its lists in <BulkSelectionProvider bulkMode>; a row ticks through RowTick, a section through SectionSelectAll, and BulkBar shows the bar.
'use client'

import { useEffect, useState, type ComponentProps } from 'react'
import BulkActionBar from '@/components/admin/queue-page/BulkActionBar'
import { useBulkSelection } from '@/components/admin/queue-page/BulkSelectionContext'
import SelectAllMatchingBanner from '@/components/admin/queue-page/SelectAllMatchingBanner'
import { selectAllMembershipKey, stableFilterKey, type SelectAllMatchingConfig } from '@/components/admin/queue-page/bulk-selection'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type TickRow = { id: string; kind: string }

/** The tick in front of one row (nothing outside select mode). The wrapping <label> is the 44px hit area on a phone: a tap on it ticks the box. */
export function RowTick({ id, kind, label }: TickRow & { label: string }) {
  const { bulkMode, isSelected, toggle } = useBulkSelection()
  if (!bulkMode) return null
  return (
    <label className={cn('inline-flex items-center justify-center', TAP_ICON_MD)}>
      {/* tap-ok: the wrapping <label> is the 44px target below md */}
      <input type="checkbox" aria-label={`Select ${label}`} checked={isSelected(id)} onChange={() => toggle(id, kind)} className="rounded border-input" />
    </label>
  )
}

/** Ticks (or clears) every selectable row of a section's current page. */
export function SectionSelectAll({ rows, label }: { rows: TickRow[]; label: string }) {
  const { bulkMode, isSelected, setMany } = useBulkSelection()
  if (!bulkMode) return null
  const all = rows.length > 0 && rows.every((r) => isSelected(r.id))
  return (
    <label className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
      {/* tap-ok: the wrapping <label> is the 44px target below md */}
      <input type="checkbox" aria-label={label} checked={all} onChange={() => setMany(rows, !all)} className="rounded border-input" />
      Select all on this page
    </label>
  )
}

/** The floating bar for the ticked rows; stays mounted while a run is still going even if the selection cleared under it.
 *  A list that can select every row matching its filters passes `selectAllMatching` (the banner offers it) and `onUndo` (the result dialog's Undo). */
export function BulkBar({ actions, selectAllMatching, onUndo }: {
  actions: ComponentProps<typeof BulkActionBar>['actions']
  selectAllMatching?: SelectAllMatchingConfig
  onUndo?: ComponentProps<typeof BulkActionBar>['onUndo']
}) {
  const { bulkMode, count, kinds, clear, selectionMode, effectiveCount, buildSelection, filterMode, enterFilterMode, exitFilterMode } = useBulkSelection()
  const [runActive, setRunActive] = useState(false)
  // Select-all captures a QUERY, not rows: when the filters change under it (or the page stops offering it) the captured selection no
  // longer describes the list, so drop it. clear(), not exitFilterMode(): that would revive ticks made before Select all.
  const liveKey = selectAllMatching ? selectAllMembershipKey(selectAllMatching) : null
  useEffect(() => {
    if (!filterMode) return
    if (liveKey === null || liveKey !== (filterMode.membershipKey ?? stableFilterKey(filterMode.filter))) clear()
  }, [filterMode, liveKey, clear])
  if (!bulkMode || (effectiveCount === 0 && !runActive)) return null
  return (
    <>
      {effectiveCount > 0 && (
        <SelectAllMatchingBanner
          selectionMode={selectionMode}
          pickedCount={count}
          effectiveCount={effectiveCount}
          selectAllMatching={selectAllMatching}
          onEnterFilterMode={enterFilterMode}
          onExit={exitFilterMode}
        />
      )}
      {/* room under the content: the bar is fixed to the viewport bottom */}
      <div aria-hidden="true" className="h-[calc(5rem+env(safe-area-inset-bottom))]" />
      <BulkActionBar
        count={Math.max(effectiveCount, count)}
        selection={buildSelection()}
        selectionMode={selectionMode}
        kinds={kinds}
        actions={actions}
        selectAllMatching={selectAllMatching ?? null}
        onClear={clear}
        onUndo={onUndo}
        onRunActiveChange={setRunActive}
      />
    </>
  )
}
