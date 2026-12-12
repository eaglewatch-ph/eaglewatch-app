// lib/map-lenses/buckets.ts
// Pure workforce-bucket model. Single source of truth for the workforce lens.
// Mirrors the 4-tier model in lib/employee-statuses.ts (the spec sources the
// mapping from those groupings). NO 'use server' — client + server safe.
import {
  EMPLOYEE_II_ACTIVE_STATUSES,
  EMPLOYEE_III_TEMP_INACTIVE_STATUSES,
  EMPLOYEE_INACTIVE_STATUSES,
} from '@/lib/employee-statuses'
import type { WorkforceBucket } from './types'

export const WORKFORCE_BUCKETS: readonly WorkforceBucket[] = ['deployed', 'tempOut', 'rtb', 'permOut'] as const

/** Days threshold for flagging an RTB guard as stale (no new movement in this many days). */
export const STALE_RTB_DAYS = 30

// Owner-confirmed RTB-for-discipline status set (2026-06-14). The discipline
// subset of EMPLOYEE_III_TEMP_INACTIVE_STATUSES — TEMPORARY OUT gets the rest.
export const RTB_STATUSES = [
  'under_investigation', 'suspended', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
] as const

export const BUCKET_META: Record<WorkforceBucket, { label: string; short: string; color: string }> = {
  deployed: { label: 'Deployed', short: 'Deployed', color: '#16a34a' }, // green
  tempOut: { label: 'Temporarily out', short: 'Temp out', color: '#f59e0b' }, // amber
  rtb: { label: 'RTB — for discipline', short: 'RTB', color: '#dc2626' }, // red
  permOut: { label: 'Permanently out', short: 'Perm out', color: '#64748b' }, // slate
}

const II = new Set<string>(EMPLOYEE_II_ACTIVE_STATUSES)
const III = new Set<string>(EMPLOYEE_III_TEMP_INACTIVE_STATUSES)
const INACTIVE = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)
const RTB = new Set<string>(RTB_STATUSES)

/** Employee.status → workforce bucket, or null for in-process / unknown. */
export function bucketForStatus(status: string): WorkforceBucket | null {
  if (RTB.has(status)) return 'rtb'
  if (II.has(status)) return 'deployed'
  if (III.has(status)) return 'tempOut' // III minus RTB (RTB matched above)
  if (INACTIVE.has(status)) return 'permOut'
  return null
}

const MOVE_DEPLOY = new Set(['assignment_order', 'request_back_to_duty', 'on_duty_borrowed', 'deployed'])
const MOVE_TEMP = new Set([
  'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
  'on_paternity_leave', 'on_training_leave', 'on_educational_leave', 'on_201_completion_leave',
])
const MOVE_RTB = new Set(['awol_unverified', 'awol_confirmed', 'awol_notice_sent', 'under_investigation', 'suspended'])
const MOVE_PERM = new Set(['resigned', 'dismissed', 'backout', 'awol_permanent'])

/**
 * guard_movement_reports.movement_type → the bucket the guard ENTERED.
 * Keep in sync with the CASE in workforce_lens_history() (migration). Used for
 * the historical-range labels + tests; the RPC re-implements the same mapping in SQL.
 */
export function bucketForMovementType(type: string): WorkforceBucket | null {
  if (MOVE_DEPLOY.has(type)) return 'deployed'
  if (MOVE_TEMP.has(type)) return 'tempOut'
  if (MOVE_RTB.has(type)) return 'rtb'
  if (MOVE_PERM.has(type)) return 'permOut'
  return null
}
