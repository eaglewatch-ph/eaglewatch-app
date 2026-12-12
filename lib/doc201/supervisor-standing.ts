// lib/doc201/supervisor-standing.ts
// Is this person a supervisor of a guard's detachment TODAY? Assigned (detachment_supervisors) OR active, non-revoked DAR coverage
// covering today PHT -- the notifySupervisors rule (plan R8-8). Read with the service role AFTER the viewer's identity is known; the
// database re-checks the same rule in doc201_hard_copy_check_promise, so this is the app's early, explainable gate.
import 'server-only'

import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { isCoverageActiveOn, type CoverageWindow } from '@/lib/notifications/coverage-window'

export type SupervisorStanding = { assignedSupervisor: boolean; coverage: CoverageWindow[] }

/** The viewer's relation to a detachment. `admin` is a service-role client. A failed read throws (callers answer a fixed retry text). */
export async function supervisorStanding(admin: any, viewerEmployeeId: string, detachmentId: string): Promise<SupervisorStanding> {
  const [{ data: assigned, error: aErr }, { data: covs, error: cErr }] = await Promise.all([
    admin.from('detachment_supervisors').select('employee_id, employees!employee_id(status)')
      .eq('detachment_id', detachmentId).eq('employee_id', viewerEmployeeId),
    admin.from('dar_supervisor_coverage').select('covering_from, covering_until, revoked_at, employees!covering_employee_id(status)')
      .eq('detachment_id', detachmentId).eq('covering_employee_id', viewerEmployeeId),
  ])
  if (aErr || cErr) throw new Error('supervisor standing read failed')
  const live = (rows: any[] | null) => (rows ?? []).filter((r) => !isPermanentOutStatus(r?.employees?.status))
  return { assignedSupervisor: live(assigned).length > 0, coverage: live(covs) }
}

/** Pure: assigned, or a coverage window in force on `today` (PHT day key; both ends inclusive, the day after is out). */
export function maySuperviseOn(s: SupervisorStanding, today: string): boolean {
  return s.assignedSupervisor || s.coverage.some((c) => isCoverageActiveOn(c, today))
}
