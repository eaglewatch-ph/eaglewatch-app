'use client'

import { createContext, useContext } from 'react'
import type { RequestType } from './RequestTypeTiles'

// Lets the admin "+ New Request" flow drive the request form's header WITHOUT
// editing the four form components (which are shared with the supervisor
// portal). When a provider is present, RequestFormShell renders:
//   - a Request Type dropdown (switch type in place, like + New Movement's
//     movement-type switcher) — replaces the old 2×2 tile step, and
//   - a "Change" link by the guard line (re-pick the guard without
//     cancel/reopen).
// The supervisor portal renders the same forms with no provider → neither
// control shows (guard + type are fixed in that flow).
export type RequestFormControls = {
  currentType: RequestType
  // The selectable types. `disabled` greys out (e.g. Consec-DO when the
  // detachment's policy forbids it).
  availableTypes: { value: RequestType; label: string; disabled?: boolean }[]
  onChangeType: (t: RequestType) => void
  // Absent on the profile entry point (guard is fixed there).
  onChangeGuard?: () => void
}

export const RequestFormControlsContext = createContext<RequestFormControls | null>(null)

export function useRequestFormControls(): RequestFormControls | null {
  return useContext(RequestFormControlsContext)
}
