'use client'

import { createContext, useContext } from 'react'

// Lets the admin "+ New Movement" flow offer a "Change" affordance on the
// typed-form header (FormShell) WITHOUT threading a callback through all ~12
// form components. NewMovementModal wraps the typed form in this provider with
// `() => setSelectedGuard(null)`, which drops back to the guard picker. The
// supervisor portal renders the same forms without a provider, so no button
// shows there (the guard is fixed in that flow).
export const ChangeGuardContext = createContext<(() => void) | null>(null)

export function useChangeGuard(): (() => void) | null {
  return useContext(ChangeGuardContext)
}
