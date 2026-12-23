'use client'

import EmployeePicker from '@/components/pickers/EmployeePicker'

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
  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">
        Guard On Duty {required && <span className="text-red-500">*</span>}
      </label>
      <EmployeePicker
        name={guardIdName}
        freeTextName={guardNameName}
        defaultValue={defaultGuardId ?? ''}
        defaultLabel={defaultGuardName ?? ''}
        defaultFreeText={defaultGuardName ?? ''}
        required={required}
        searchOpts={GUARD_SEARCH}
        onChange={(e) => onPick?.(e ? { id: e.id, name: e.full_name } : { id: null, name: '' })}
      />
    </div>
  )
}
