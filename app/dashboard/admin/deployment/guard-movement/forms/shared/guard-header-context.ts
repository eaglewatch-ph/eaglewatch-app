'use client'

import { createContext, useContext } from 'react'

// Lets FormShell render the guard's photo avatar in the typed-form header
// WITHOUT threading it through all ~12 form components. NewMovementModal (admin
// "+ New Movement") provides it from the picked guard. Absent in the supervisor
// portal → FormShell just shows the name (no avatar), unchanged.
export type GuardHeaderInfo = { id: string; photoUrl?: string | null }

export const GuardHeaderContext = createContext<GuardHeaderInfo | null>(null)

export function useGuardHeader(): GuardHeaderInfo | null {
  return useContext(GuardHeaderContext)
}
