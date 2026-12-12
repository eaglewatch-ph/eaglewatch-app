// components/reports/dq-fix/runnable-options.ts
import type { DqFix, FixOption } from '@/lib/store-shifts/dq-fix-suggest'

export interface FixCapabilities {
  /** edit right on the master-lists section (windows, drift) */
  masterLists: boolean
  /** edit right on the clients section (terminate, IDOF filing) */
  clients: boolean
  /** VIEW right on detachments (open_link only navigates to the store page) */
  viewDetachments: boolean
}

function allowed(o: FixOption, can: FixCapabilities): boolean {
  switch (o.action) {
    case 'open_link': return can.viewDetachments
    case 'file_idof_increase':
    case 'file_idof_decrease':
    case 'terminate': return can.clients
    case 'fill_window':
    case 'clear_window':
    case 'resolve_drift': return can.masterLists
  }
}

/** Options the viewer may run, primary first. A terminate whose slot clear
 *  needs master-lists edit the viewer lacks keeps the terminate but zeroes
 *  slotCount (the dialog then hides the "also clear slots" checkbox). */
export function runnableOptions(fix: DqFix, can: FixCapabilities): FixOption[] {
  return [fix.primary, ...fix.alternatives]
    .filter((o) => allowed(o, can))
    .map((o) => (o.action === 'terminate' && !can.masterLists ? { ...o, slotCount: 0 } : o))
}
