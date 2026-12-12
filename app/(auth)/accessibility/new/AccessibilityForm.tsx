'use client'

import { useActionState } from 'react'
import type { ManagedOption } from '@/lib/option-lists/types'
import type { AccessibilityFormSettings } from '@/lib/accessibility/form-settings'
import { submitAccessibilityReport } from './actions'
import AccessibilityFormView, { type Employee } from './AccessibilityFormView'
import type { OwnOpenCase } from '@/lib/accessibility/address-check/guard-case'

export default function AccessibilityForm({
  employee,
  settings,
  cityOptions,
  cityDegraded,
  nextPath,
  ownCase = null,
}: {
  employee: Employee
  settings: AccessibilityFormSettings
  /** The shared City list (guard session, no counts). Empty is fine: the field
   *  still takes a typed city. */
  cityOptions: ManagedOption[]
  cityDegraded: boolean
  /** Where the accessibility gate intercepted this guard, already validated
   *  server-side. Carried through the submit so filing returns them to the
   *  page they actually asked for. */
  nextPath?: string | null
  /** HR has an open address case for this guard: the notice shows and the address is read-only. */
  ownCase?: OwnOpenCase | null
}) {
  const [state, formAction, isPending] = useActionState(submitAccessibilityReport, {})
  return (
    <AccessibilityFormView
      employee={employee}
      settings={settings}
      cityOptions={cityOptions}
      cityDegraded={cityDegraded}
      nextPath={nextPath}
      ownCase={ownCase}
      formAction={formAction}
      isPending={isPending}
      errorText={state?.error}
    />
  )
}
