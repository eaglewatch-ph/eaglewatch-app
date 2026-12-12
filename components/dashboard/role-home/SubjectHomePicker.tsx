'use client'

import { useUrlParams } from '@/lib/use-url-params'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import type { EmployeeSearchResult } from '@/lib/employee-search'

/**
 * Admin / super-admin subject switcher for the role-home pages. Lets an admin
 * viewer pick WHICH Security Assistant (or guard) home to view; selection drives
 * the page's `?as=<employeeId>` param. Type-ahead via the shared EmployeePicker,
 * restricted to the matching `employee_type`. Not shown to non-admin SAs/guards
 * (they only ever see their own home).
 */
export function SubjectHomePicker({
  role,
  currentAsId,
  currentLabel,
}: {
  role: 'sa' | 'guard'
  currentAsId: string
  currentLabel?: string
}) {
  const { writeParams } = useUrlParams()
  const noun = role === 'sa' ? 'Security Assistant' : 'guard'

  return (
    <div className="rounded-lg border border-indigo-100 bg-indigo-50/60 px-3 py-2">
      <label className="mb-1 block text-xs font-medium text-indigo-700">
        <span aria-hidden="true">👁</span> Admin view — viewing as {noun}:
      </label>
      <EmployeePicker
        // Re-mount when the subject changes so the uncontrolled picker resets
        // to the new selection (EmployeePicker has no controlled value prop).
        key={currentAsId || 'none'}
        name="subject-home-picker"
        defaultValue={currentAsId}
        defaultLabel={currentLabel ?? ''}
        placeholder={
          role === 'sa'
            ? 'Search a Security Assistant by name…'
            : 'Search a guard by name or code…'
        }
        searchOpts={{ employeeTypes: [role] }}
        inlineResults
        onChange={(emp: EmployeeSearchResult | null) => {
          writeParams((next) => {
            if (emp) next.set('as', emp.id)
            else next.delete('as')
            // Reset the SA per-client tile filter + the legacy preview flag so the
            // newly-picked subject starts clean.
            next.delete('client')
            next.delete('preview')
          }, { push: true })
        }}
      />
    </div>
  )
}
