'use client'

import ManagedCombobox, { type ManagedComboboxProps } from '@/components/ManagedCombobox'
import { bySortOrderThenLabel } from '@/components/managed-combobox/selection'
import {
  createLabelInline,
  renameLabelInline,
  deleteLabelInline,
  undoNctLabelChange,
  fetchNctLabelChanges,
  fetchNctLabelOptions,
} from './actions'
import { NCT_HISTORY_DESCRIPTION } from './label-errors'

type Props = Omit<
  ManagedComboboxProps,
  'valueKind' | 'noun' | 'nounPlural' | 'usageLabel' | 'sortItems' | 'historyDescription' | 'onCreate' | 'onRename' | 'onDelete' | 'onUndo' | 'onFetchChanges' | 'onReload'
>

/**
 * ManagedCombobox bound to the non-conforming-tag labels. The form submits the label's ID (`valueKind="id"`);
 * the list keeps the admins' sort order, not the alphabet. No router.refresh(): the combobox updates its own
 * options, and a refresh would re-render the page under a half-filled form for nothing.
 */
export default function NctLabelCombobox(props: Props) {
  return (
    <ManagedCombobox
      {...props}
      valueKind="id"
      noun="label"
      nounPlural="labels"
      usageLabel="non-conforming tags"
      sortItems={bySortOrderThenLabel}
      // Only merges are journalled for tag labels: a plain rename keeps the id (no tag moves) and a delete only
      // succeeds when nothing uses the label.
      historyDescription={NCT_HISTORY_DESCRIPTION}
      onCreate={(label) => createLabelInline(label)}
      onRename={(option, label) => renameLabelInline(option.id, label)}
      onDelete={(option) => deleteLabelInline(option.id)}
      onUndo={(changeId) => undoNctLabelChange(changeId)}
      onFetchChanges={() => fetchNctLabelChanges()}
      onReload={() => fetchNctLabelOptions()}
    />
  )
}
