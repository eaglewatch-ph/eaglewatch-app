'use client'

import ManagedCombobox, { type ManagedComboboxProps } from '@/components/ManagedCombobox'
import {
  createStoreTypeInline,
  renameStoreTypeInline,
  deleteStoreTypeInline,
  undoStoreTypeChange,
  fetchStoreTypeChanges,
  fetchStoreTypeOptions,
} from './actions'
import { STORE_TYPE_HISTORY_DESCRIPTION } from './store-type-errors'
import type { UndoOutcome } from '@/lib/option-lists/types'

type Props = Omit<
  ManagedComboboxProps,
  'valueKind' | 'noun' | 'nounPlural' | 'usageLabel' | 'historyDescription' | 'onCreate' | 'onRename' | 'onDelete' | 'onUndo' | 'onFetchChanges' | 'onReload'
> & {
  /** A merge made in this picker succeeded: the stores in `movedStoreIds` went from `sourceId` to `targetId`. */
  onMerged?: (sourceId: string, targetId: string, changeId: number | null, movedStoreIds: string[]) => void
  /** An undo made in this picker (toast or Recent changes) succeeded. */
  onUndone?: (changeId: number, outcome: UndoOutcome) => void
}

/**
 * ManagedCombobox bound to the store types. The store form submits the type's ID (`valueKind="id"`); the list is
 * ordered by name (the component's default). No router.refresh(): the combobox updates its own options, and a
 * refresh would re-render the page under a half-filled form for nothing.
 */
export default function StoreTypeCombobox({ onMerged, onUndone, ...props }: Props) {
  return (
    <ManagedCombobox
      {...props}
      valueKind="id"
      noun="store type"
      nounPlural="store types"
      usageLabel="stores"
      // Only merges are journalled for store types: a plain rename keeps the id (no store moves) and a delete only
      // succeeds when no store uses the type.
      historyDescription={STORE_TYPE_HISTORY_DESCRIPTION}
      onCreate={(name) => createStoreTypeInline(name)}
      // Told before the result reaches the picker, so the host has it by the time the picker stops being busy.
      onRename={async (option, name) => {
        const res = await renameStoreTypeInline(option.id, name)
        if (res.ok && res.merged) onMerged?.(option.id, res.option.id, res.changeId, res.movedStoreIds ?? [])
        return res
      }}
      onDelete={(option) => deleteStoreTypeInline(option.id)}
      onUndo={async (changeId) => {
        const res = await undoStoreTypeChange(changeId)
        if (res.ok) onUndone?.(changeId, res)
        return res
      }}
      onFetchChanges={() => fetchStoreTypeChanges()}
      onReload={() => fetchStoreTypeOptions()}
    />
  )
}
