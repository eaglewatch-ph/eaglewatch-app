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

type Props = Omit<
  ManagedComboboxProps,
  'valueKind' | 'noun' | 'nounPlural' | 'usageLabel' | 'historyDescription' | 'onCreate' | 'onRename' | 'onDelete' | 'onUndo' | 'onFetchChanges' | 'onReload'
>

/**
 * ManagedCombobox bound to the store types. The store form submits the type's ID (`valueKind="id"`); the list is
 * ordered by name (the component's default). No router.refresh(): the combobox updates its own options, and a
 * refresh would re-render the page under a half-filled form for nothing.
 */
export default function StoreTypeCombobox(props: Props) {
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
      onRename={(option, name) => renameStoreTypeInline(option.id, name)}
      onDelete={(option) => deleteStoreTypeInline(option.id)}
      onUndo={(changeId) => undoStoreTypeChange(changeId)}
      onFetchChanges={() => fetchStoreTypeChanges()}
      onReload={() => fetchStoreTypeOptions()}
    />
  )
}
