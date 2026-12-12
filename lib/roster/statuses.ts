import { EMPLOYEE_IN_PROCESS_STATUSES, EMPLOYEE_ACTIVE_WORKFORCE_STATUSES } from '@/lib/employee-statuses'

// Runtime status sets for the roster candidate pool. Kept OUT of types.ts so
// that the shared type module stays type-only (no value imports, no Set
// constructor) and can't drag runtime code across an RSC boundary.

/** Candidate pool = everyone except the 5 permanent-out statuses + awol_notice_sent (owner decision). */
export const ROSTER_CANDIDATE_STATUSES: string[] =
  [...EMPLOYEE_IN_PROCESS_STATUSES, ...EMPLOYEE_ACTIVE_WORKFORCE_STATUSES].filter((s) => s !== 'awol_notice_sent')

/** Statuses that occupy a counted post (pulling one moves a body) → the Transfers group. */
export const ROSTER_TRANSFER_STATUSES = new Set(['on_duty', 'borrowed', 'issued_assignment_order'])
