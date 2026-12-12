// lib/biometrics/escalate-to-ias.ts
//
// Build an IasRecordDraft from a biometric_violations row. The draft is
// then handed to the existing IAS create flow.
//
// Note on `incident_when`: ias_records.incident_when is a timestamptz column,
// so we emit an ISO timestamp anchored at 00:00 PHT (Asia/Manila, +08:00) on
// the work_date. The "(shift, expected HH:MM)" hint moves into incident_what
// so the qualitative context survives the type coercion.

import type { IasRecordDraft } from '@/lib/ias/types'

type ViolationInput = {
  id: string
  guard_id: string
  detachment_id: string
  work_date: string
  shift: 'DS' | 'NS'
  violation_type: string
  violation_data: Record<string, any>
}

type PrefillInput = {
  violation: ViolationInput
  guardFullName: string
  detachmentName: string
}

const DEVIATION_LABELS: Record<string, string> = {
  tardiness_mounting: 'Tardiness — Guard Mounting',
  tardiness_duty: 'Tardiness — Official Duty',
  no_time_in: 'Time-keeping — No Time IN',
  no_time_out: 'Time-keeping — No Time OUT',
  wrong_io_setting: 'Time-keeping — Wrong I/O Setting',
  undertime: 'Undertime',
  successive_do: 'Successive Day-Off',
  workday_pattern: 'Workday / Day-off Pattern Violation',
  excessive_io: 'Excessive In/Out Scans',
  relief_late_arrival: 'Relief — Late Arrival',
  equitable_day_off_violation: 'Equitable Day-Off Violation',
}

function whatFromViolation(v: ViolationInput): string {
  switch (v.violation_type) {
    case 'tardiness_mounting':
    case 'tardiness_duty': {
      const m = v.violation_data.minutesLate ?? '?'
      const start = v.violation_data.shiftStartPHT ?? '?'
      return `Reported ${m} minutes late for ${v.shift} duty (scan IN at ${v.violation_data.scanInAt ?? '?'}). Expected ${start} on ${v.shift} shift.`
    }
    case 'no_time_in':  return `No biometric time-in for ${v.shift} duty though DAR shows guard present.`
    case 'no_time_out': return `No biometric time-out for ${v.shift} duty though DAR shows guard present.`
    case 'wrong_io_setting': return `Biometric IN/OUT scans appear flipped (IN ${v.violation_data.scanInAt}, OUT ${v.violation_data.scanOutAt}).`
    case 'undertime': return `Rendered ${v.violation_data.hoursRendered}h vs prescribed ${v.violation_data.prescribed}h (shortfall ${v.violation_data.shortfallHours}h).`
    case 'successive_do': return `Missing scans on consecutive days ${(v.violation_data.missingDates ?? []).join(', ')} (pattern ${v.violation_data.pattern}).`
    case 'workday_pattern': return `Scanned only ${v.violation_data.workDaysScanned} of ${v.violation_data.periodDays} period days (expected ≥${v.violation_data.expectedMin}, pattern ${v.violation_data.pattern}).`
    case 'excessive_io': return `Cluster size IN=${v.violation_data.clusterSizeIn}, OUT=${v.violation_data.clusterSizeOut} exceeds threshold ${v.violation_data.threshold}.`
    case 'relief_late_arrival': return `Relief arrived ${v.violation_data.minutesLate} minutes past expected (${v.violation_data.reliefExpectedAt}).`
    case 'equitable_day_off_violation': return `Took ${v.violation_data.dayOffsTaken} day-off(s) in ${v.violation_data.periodDays} days (expected ≥${v.violation_data.expectedMin}).`
    default: return `Violation type ${v.violation_type}; data: ${JSON.stringify(v.violation_data)}`
  }
}

function whenFromViolation(v: ViolationInput): string {
  // ias_records.incident_when is timestamptz. Anchor at 00:00 PHT (+08:00) on
  // the work_date so the column coerces cleanly. Shift-level context lives in
  // incident_what (see whatFromViolation).
  return `${v.work_date}T00:00:00+08:00`
}

export function prefillIASFromViolation(input: PrefillInput): IasRecordDraft {
  const v = input.violation
  return {
    guard_id: v.guard_id,
    detachment_id: v.detachment_id,
    deviation: DEVIATION_LABELS[v.violation_type] ?? v.violation_type,
    time_observed: v.violation_data.scanInAt ?? null,
    incident_who: input.guardFullName,
    incident_what: whatFromViolation(v),
    incident_where: input.detachmentName,
    incident_when: whenFromViolation(v),
    incident_why: '[To be filled by the guard during investigation]',
  }
}
