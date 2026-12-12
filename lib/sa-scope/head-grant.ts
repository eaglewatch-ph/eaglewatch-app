// lib/sa-scope/head-grant.ts
// Pure, client-safe: is a head-SA grant on this employee actually in force? Mirrors the DB helper
// (it requires employees.employee_type = 'sa') plus the "permanently out" statuses. The admin chips
// (Supervisors tab + employee profile, via head-chips.ts) call it. HeadSaEditor does NOT: it grades
// the same rule itself from the server-computed HeadSaRow flags (load-head-sas.ts), which also carry
// the login check this pure helper cannot see.
import { isPermanentOutStatus } from '@/lib/employee-statuses'

export function isHeadGrantEffective(
  employeeType: string | null | undefined,
  status: string | null | undefined,
): boolean {
  return employeeType === 'sa' && !isPermanentOutStatus(status)
}
