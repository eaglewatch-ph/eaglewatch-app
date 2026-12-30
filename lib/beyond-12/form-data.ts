// FormData -> the `p_report` object the Beyond 12 RPCs take. Pure and client-safe: the form calls it for its live "Time Extended" line
// and the server actions call it on the submitted fields, so both read a report the same way.
//
// Clock fields arrive as a `<field>_date` + `<field>_time` pair (PHT) and are stored EXACTLY as typed (phtLocalToIso): the form only
// SUGGESTS dates (lib/beyond-12/clock.ts suggestDate), it never rewrites what the supervisor chose, and the database refuses the
// dependencies that cannot be true. Keys the database owns (stage, acknowledgements, submitted_by ...) are never read from the form.

import { phtLocalToIso } from '@/lib/datetime/pht'
import { RECALL_FIELDS } from './validate'

export type ReportPayload = Record<string, string | boolean | null>

/** The six clock moments: form field prefix -> the column the RPC reads. */
export const CLOCK_COLUMNS = {
  regular_end: 'regular_end_at',
  recalled_at: 'recalled_at',
  recalled_time_in: 'recalled_time_in_at',
  time_out: 'time_out_at',
  recalled_duty_end: 'recalled_duty_end_at',
  unmanned_from: 'unmanned_from_at',
} as const

const TEXT_FIELDS = ['report_type', 'guard_id', 'incident_date', 'shift', 'post_assigned', 'reason', 'recalled_guard_id', 'reported_by_name'] as const
const YMD = /^\d{4}-\d{2}-\d{2}$/
const HM = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/

function read(fd: FormData, name: string): string {
  const v = fd.get(name)
  return typeof v === 'string' ? v.trim() : ''
}

/** `<prefix>_date` + `<prefix>_time` as an ISO instant, or null when either half is blank or malformed. */
function clockInstant(fd: FormData, prefix: string): string | null {
  const date = read(fd, `${prefix}_date`)
  const time = read(fd, `${prefix}_time`)
  if (!YMD.test(date) || !HM.test(time)) return null
  return phtLocalToIso(`${date}T${time.slice(0, 5)}`)
}

export function toReportPayload(fd: FormData): ReportPayload {
  const out: ReportPayload = {}
  for (const f of TEXT_FIELDS) out[f] = read(fd, f) || null
  for (const [prefix, column] of Object.entries(CLOCK_COLUMNS)) out[column] = clockInstant(fd, prefix)
  const hazard = read(fd, 'hazard_pay')
  out.hazard_pay = hazard === 'yes' ? true : hazard === 'no' ? false : null
  // "No guard was recalled" (Beyond 12 only): whatever a recalled field holds is not sent.
  out.no_guard_recalled = read(fd, 'guard_recalled') === 'no' && out.report_type !== 'unmanned_post'
  if (out.no_guard_recalled) for (const f of RECALL_FIELDS) out[f] = null
  return out
}
