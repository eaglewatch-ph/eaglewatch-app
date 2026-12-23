'use client'

import { useState } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { TAP_MD } from '@/lib/ui/tap-target'

// Module-level: EmployeePicker searches again whenever this object's identity changes.
const GUARD_SEARCH = { employeeTypes: ['guard'], excludePlaceholders: true }

interface Props {
  /** Hidden input name for the picked guard's UUID. Empty when free-text. */
  guardIdName: string
  /** Hidden input name for the guard's display name. */
  guardNameName: string
  /** Initial values (edit mode). */
  defaultGuardId?: string | null
  defaultGuardName?: string | null
  required?: boolean
  /** Notify parent so it can fetch this guard's noncompliance data. */
  onPick?: (guard: { id: string | null; name: string }) => void
}

export default function GuardPicker({
  guardIdName,
  guardNameName,
  defaultGuardId,
  defaultGuardName,
  required,
  onPick,
}: Props) {
  // The two modes are kept here, not by EmployeePicker: what it shows as a label or has in its search box is never a submitted name.
  const [mode, setMode] = useState<'list' | 'free'>(defaultGuardName && !defaultGuardId ? 'free' : 'list')
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(
    defaultGuardId ? { id: defaultGuardId, name: defaultGuardName ?? '' } : null,
  )
  const [freeText, setFreeText] = useState(defaultGuardId ? '' : (defaultGuardName ?? ''))

  // Each switch drops the value of the mode being left.
  function switchToList() {
    if (mode === 'list') return
    setMode('list')
    setFreeText('')
    onPick?.({ id: null, name: '' })
  }

  function switchToFreeText() {
    if (mode === 'free') return
    setMode('free')
    setPicked(null)
    onPick?.({ id: null, name: freeText.trim() })
  }

  const modeClass = (active: boolean) => (active ? 'bg-blue-50 text-blue-700 font-medium' : 'text-muted-foreground hover:bg-muted')

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">
        Guard On Duty {required && <span className="text-red-500">*</span>}
      </label>
      <div className="flex items-center gap-1 mb-1.5 text-xs">
        <button type="button" onClick={switchToList} className={`inline-flex items-center px-2 py-0.5 rounded ${TAP_MD} ${modeClass(mode === 'list')}`}>
          Pick from list
        </button>
        <button type="button" onClick={switchToFreeText} className={`inline-flex items-center px-2 py-0.5 rounded ${TAP_MD} ${modeClass(mode === 'free')}`}>
          Type guard name
        </button>
      </div>

      <input type="hidden" name={guardNameName} value={mode === 'list' ? (picked?.name ?? '') : freeText.trim()} />

      {mode === 'list' ? (
        <EmployeePicker
          name={guardIdName}
          defaultValue={picked?.id ?? ''}
          defaultLabel={picked?.name ?? ''}
          required={required}
          searchOpts={GUARD_SEARCH}
          onChange={(e) => {
            setPicked(e ? { id: e.id, name: e.full_name } : null)
            onPick?.(e ? { id: e.id, name: e.full_name } : { id: null, name: '' })
          }}
        />
      ) : (
        <>
          <input type="hidden" name={guardIdName} value="" />
          <input
            type="text"
            value={freeText}
            onChange={(e) => {
              setFreeText(e.target.value)
              onPick?.({ id: null, name: e.target.value.trim() })
            }}
            placeholder="Enter guard's full name"
            className={`w-full px-3 py-2 text-base md:text-sm border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
            required={required}
          />
          {freeText.trim() && (
            <p className="text-xs text-muted-foreground mt-1">
              Selected: <span className="font-medium text-foreground">{freeText.trim()}</span>
              <span className="text-amber-600 ml-1">(free text)</span>
            </p>
          )}
        </>
      )}
    </div>
  )
}
