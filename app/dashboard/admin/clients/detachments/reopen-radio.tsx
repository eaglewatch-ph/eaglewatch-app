'use client'

import { TAP_MD } from '@/lib/ui/tap-target'

export const REOPEN_MISTAKE_LABEL = 'The termination was a mistake — erase it'
export const REOPEN_REOPENED_LABEL = 'The store reopened — keep the closed period'

// The label is the real tap target (sr-only radio + drawn indicator), as the other forms do (lint:tap).
// Shared by ReactivateDialog (one store) and StatusBulkDialog (a selection) so the two read and behave alike.
// `value` + `required` let the detachment form submit the choice through FormData (name="reopen"); the dialogs ignore them.
export function RadioRow({ checked, onSelect, label, id, value, required }: {
  checked: boolean; onSelect: () => void; label: string; id?: string; value?: string; required?: boolean
}) {
  return (
    <label className={`flex items-center gap-3 rounded-md px-1 text-sm cursor-pointer ${TAP_MD}`}>
      <input id={id} type="radio" name="reopen" value={value} required={required} checked={checked} onChange={onSelect} className="peer sr-only" />
      <span aria-hidden className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full border-2 border-gray-400 peer-checked:border-gray-900 peer-focus-visible:ring-2 peer-focus-visible:ring-offset-1 peer-focus-visible:ring-gray-900 after:h-2 after:w-2 after:rounded-full after:bg-gray-900 after:opacity-0 peer-checked:after:opacity-100" />
      <span>{label}</span>
    </label>
  )
}
