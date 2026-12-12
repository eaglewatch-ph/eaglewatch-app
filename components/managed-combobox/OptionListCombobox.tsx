'use client'

import ManagedCombobox, { type ManagedComboboxProps } from '@/components/ManagedCombobox'
import {
  addOptionListValue,
  renameOptionListValue,
  deleteOptionListValue,
  undoOptionListChange,
  fetchOptionListChanges,
  fetchOptionList,
} from '@/lib/option-lists/actions'
import { OPTION_LISTS, type OptionListKey } from '@/lib/option-lists/registry'

type Props = { listKey: OptionListKey } & Omit<
  ManagedComboboxProps,
  'onCreate' | 'onRename' | 'onDelete' | 'onUndo' | 'onFetchChanges' | 'onReload' | 'noun' | 'nounPlural' | 'usageLabel'
>

/**
 * ManagedCombobox bound to a shared option list. No router.refresh(): the
 * combobox updates its own options, and a refresh would re-render the page
 * under a half-filled form for nothing.
 */
export default function OptionListCombobox({ listKey, ...rest }: Props) {
  const cfg = OPTION_LISTS[listKey]
  return (
    <ManagedCombobox
      {...rest}
      noun={cfg.noun}
      nounPlural={cfg.nounPlural}
      usageLabel={cfg.usageLabel}
      onCreate={(label) => addOptionListValue(listKey, label)}
      onRename={(option, label) => renameOptionListValue(listKey, option.id, label)}
      onDelete={(option) => deleteOptionListValue(listKey, option.id)}
      onUndo={(changeId) => undoOptionListChange(changeId)}
      onFetchChanges={() => fetchOptionListChanges(listKey)}
      onReload={async () => {
        const r = await fetchOptionList(listKey)
        return r.ok ? { ok: true, options: r.options } : r
      }}
    />
  )
}
