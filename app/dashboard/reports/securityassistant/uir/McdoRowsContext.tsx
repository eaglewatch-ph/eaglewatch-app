'use client'

// Delivery state of the McDo UIRs on the current page, handed down to the row cells and the detail sheet without threading
// three more props through every row component. Empty for any client other than McDonald's (the server only loads chips there).
import { createContext, useContext } from 'react'
import McdoSendChip, { type McdoChipData } from '@/components/reports/McdoSendChip'

export type McdoRowsValue = { chips: Record<string, McdoChipData>; isAdmin: boolean; canEdit: boolean }

const McdoRowsContext = createContext<McdoRowsValue>({ chips: {}, isAdmin: false, canEdit: false })

export const McdoRowsProvider = McdoRowsContext.Provider

export function useMcdoRow(uirId: string): { chip: McdoChipData | null; isAdmin: boolean; canEdit: boolean } {
  const v = useContext(McdoRowsContext)
  return { chip: v.chips[uirId] ?? null, isAdmin: v.isAdmin, canEdit: v.canEdit }
}

/** The chip under a row's status badge; nothing for a row with no send state. */
export function McdoRowChip({ uirId }: { uirId: string }) {
  const { chip } = useMcdoRow(uirId)
  if (!chip) return null
  return <div className="mt-1"><McdoSendChip data={chip} /></div>
}
