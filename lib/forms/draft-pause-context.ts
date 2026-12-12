'use client'

import { createContext, useContext } from 'react'

// While true, the draft hooks (useControlledDraft, useNativeDraft) neither write nor remove the stored draft; restoring
// on mount is unchanged. QuickFileModal provides it around a panel that stays open after ANOTHER account signed in on the
// same phone: the panel's drafts are keyed on the first account's id, so whatever is typed from then on must not be saved
// under that key, and a submit/discard must not delete the first account's stored draft. Absent (the default, false) in
// every other form, so they are untouched. A lock that lifts (the first account signs back in) resumes saving.
export const DraftPauseContext = createContext(false)

export function useDraftPaused(): boolean {
  return useContext(DraftPauseContext)
}
