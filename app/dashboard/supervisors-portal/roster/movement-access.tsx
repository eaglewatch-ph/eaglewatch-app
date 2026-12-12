'use client'

import { createContext, useContext } from 'react'

// Whether the viewer may file a guard movement from the roster. The server page computes it (an admin needs
// Deployment edit: an admin filing from here applies the movement at once, so submitGuardMovement's inner gate
// asks for it) and RosterTable provides it here, so every status pill and "File movement" action in the
// sections follows one flag instead of threading a prop through each card and table. Supervisors are always true.
const MovementAccessContext = createContext<boolean>(true)

export const MovementAccessProvider = MovementAccessContext.Provider

export function useCanFileMovements(): boolean {
  return useContext(MovementAccessContext)
}
