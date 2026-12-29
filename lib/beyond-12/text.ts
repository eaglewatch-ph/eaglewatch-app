// Builds the guide's text message from a report. Labels and order follow lib/beyond-12/template.ts (text.test.ts guards the drift);
// an unknown value prints "To follow". Pure and client-safe.

import { formatDatePHT } from '@/lib/datetime/pht'
import { durationLabel, hhmmH } from './clock'
import type { Beyond12Report } from './types'
import { noGuardRecalled } from './validate'

const TO_FOLLOW = 'To follow'

const text = (v: string | null | undefined): string => {
  const t = v?.trim()
  return t ? t : TO_FOLLOW
}
const orFollow = (v: string | null): string => v ?? TO_FOLLOW
const stageWord = (r: Beyond12Report): string => (r.stage === 'final' ? 'FINAL' : 'INITIAL')
const whenText = (r: Beyond12Report): string => (/^\d{4}-\d{2}-\d{2}$/.test(r.incident_date) ? formatDatePHT(r.incident_date) : TO_FOLLOW)

export function buildBeyond12Text(r: Beyond12Report): string {
  const shift = r.shift === 'day' ? 'Day shift' : r.shift === 'night' ? 'Night shift' : TO_FOLLOW
  const hazard = r.hazard_pay === true ? 'Yes' : r.hazard_pay === false ? 'No' : TO_FOLLOW
  // Only a Final says so: on an Initial the recall details may simply be still to follow.
  const recall =
    r.stage === 'final' && noGuardRecalled(r)
      ? ['No guard was recalled']
      : [
          `Recalled Guard's Name: ${text(r.recalled_guard_name)}`,
          `Time Recalled by Supervisor: ${orFollow(hhmmH(r.recalled_at))}`,
          `Time In: ${orFollow(hhmmH(r.recalled_time_in_at))}`,
          `No. of Hours Duty: ${orFollow(durationLabel(r.recalled_time_in_at, r.recalled_duty_end_at))}`,
        ]
  return [
    `BEYOND 12 HOURS REPORT (${stageWord(r)})`,
    'A. Incident',
    'What: Beyond 12 hours',
    `Who: ${text(r.guard_name)}`,
    `Where: ${text(r.detachment_name)}`,
    `When: ${whenText(r)}`,
    `Why: ${text(r.reason)}`,
    'B. Recalled Guard',
    ...recall,
    `Eligible for Hazard Pay: ${hazard}`,
    'C. Extending (Outgoing) Guard',
    `Shift: ${shift}`,
    `Post Assigned: ${text(r.post_assigned)}`,
    `End Time of Regular Duty: ${orFollow(hhmmH(r.regular_end_at))}`,
    `Time Out: ${orFollow(hhmmH(r.time_out_at))}`,
    `Time Extended: ${orFollow(durationLabel(r.regular_end_at, r.time_out_at))}`,
    `Reported by: ${text(r.reported_by_name)}`,
  ].join('\n')
}

export function buildUnmannedText(r: Beyond12Report): string {
  // A Final with no covering guard means nobody took the post back: "None". An Initial may simply not know yet, and a covering guard who
  // is picked but whose name did not load is "To follow", never "None".
  const covering = r.recalled_guard_name?.trim() ? r.recalled_guard_name.trim() : r.stage === 'final' && !r.recalled_guard_id ? 'None' : TO_FOLLOW
  return [
    `UNMANNED POST REPORT (${stageWord(r)})`,
    'What: Unmanned post',
    `Who: ${text(r.guard_name)}`,
    `Where: ${text(r.detachment_name)}`,
    `When: ${whenText(r)}`,
    `Why: ${text(r.reason)}`,
    `Post: ${text(r.post_assigned)}`,
    `Unmanned From: ${orFollow(hhmmH(r.unmanned_from_at))}`,
    `Covering Guard: ${covering}`,
    `Covered At: ${orFollow(hhmmH(r.recalled_time_in_at))}`,
    `Hours Unmanned: ${orFollow(durationLabel(r.unmanned_from_at, r.recalled_time_in_at))}`,
    `Reported by: ${text(r.reported_by_name)}`,
  ].join('\n')
}

export function buildReportText(r: Beyond12Report): string {
  return r.report_type === 'unmanned_post' ? buildUnmannedText(r) : buildBeyond12Text(r)
}
