// lib/doc201/scan-history-access.ts
// Pure: who may open an old scan from doc201_scan_history (R9-10). RLS on the table is `edr_read`'s audience (any active admin, any
// supervisor, the guard) and the storage bucket lets any supervisor read any object, but signed URLs are minted by the service role,
// so THIS decision is the effective gate: admin tier with 201 view, an assigned or covering supervisor of the guard's detachment, or
// the guard themselves (alias-aware employee identity).

import { isCoverageActiveOn, type CoverageWindow } from '@/lib/notifications/coverage-window'

export type ScanHistoryAccessInput = {
  /** Admin tier AND can view the HR or Deployment (201) section. */
  adminWith201View: boolean
  /** The viewer's employees.id (alias-aware lookup), null = none. */
  viewerEmployeeId: string | null
  /** The guard the scan belongs to. */
  historyEmployeeId: string
  /** The viewer has a detachment_supervisors row at the guard's detachment (and is not permanently out). */
  assignedSupervisor: boolean
  /** The viewer's dar_supervisor_coverage rows at the guard's detachment (viewer not permanently out). */
  coverage: CoverageWindow[]
  /** PHT day key. */
  today: string
}

export function mayReadScanHistory(i: ScanHistoryAccessInput): boolean {
  if (i.adminWith201View) return true
  if (!i.viewerEmployeeId) return false
  if (i.viewerEmployeeId === i.historyEmployeeId) return true
  if (i.assignedSupervisor) return true
  return i.coverage.some((c) => isCoverageActiveOn(c, i.today))
}
