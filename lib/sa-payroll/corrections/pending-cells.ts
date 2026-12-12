// lib/sa-payroll/corrections/pending-cells.ts
// CLIENT-SAFE, pure. Waiting-request chips for the Compliance matrix: which owed (draft / missing) cells have a waiting SA correction
// request whose TARGET falls in the cell's period. Attribution is pendingForPeriod's (PHT day of the target); nothing here does date math.

import { cellKeyOf } from '@/lib/sa-payroll/open-duty-shared'
import { pendingForPeriod, type PendingRequest } from './request-state'
import { waitingForSaHref } from './waiting-links'

export type PendingCell = { count: number; href: string }

/** Key = cellKeyOf(saId, periodStart). Only cells with at least one waiting request get an entry. */
export function pendingByCell(
  items: readonly PendingRequest[],
  cells: readonly { saId: string; periodStart: string; periodEnd: string }[],
): Record<string, PendingCell> {
  const out: Record<string, PendingCell> = {}
  for (const c of cells) {
    const n = pendingForPeriod(items, c.saId, c.periodStart, c.periodEnd).length
    if (n > 0) out[cellKeyOf(c.saId, c.periodStart)] = { count: n, href: waitingForSaHref(c.saId) }
  }
  return out
}
