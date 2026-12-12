// app/dashboard/admin/manhour/manpower-deviation/_shared/detail-refetch.tsx
//
// Lets the review controls inside UrgentDetailSheet ask the sheet to re-read its row. The sheet keeps the row in CLIENT state (fetched by a
// server action on open), so a router refresh never updates it: after a decision lands ('decided') or the server answers "someone else
// already reviewed this" ('stale'), the controls call this so the panel shows the true status instead of live buttons on a decided row.
// The callback returns whether the sheet took the notice: false when it ignored a late call (sheet closed or switched row), so the controls can
// surface the message another way (a toast) instead of dropping it.
// Default null: outside the sheet (the inline expanded panels, whose row comes from the refreshed server render) there is nothing to re-read.

'use client'

import { createContext, useContext } from 'react'

export type DetailRefetchReason = 'decided' | 'stale'

export const DetailRefetchContext = createContext<((reason: DetailRefetchReason) => boolean) | null>(null)

/** The sheet's re-read callback, or null when the control is not inside UrgentDetailSheet. */
export function useDetailRefetch(): ((reason: DetailRefetchReason) => boolean) | null {
  return useContext(DetailRefetchContext)
}
