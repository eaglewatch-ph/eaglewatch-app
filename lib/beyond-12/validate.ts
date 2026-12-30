// Client-side mirror of the database checks (beyond12__missing_final in supabase/migrations/20270317110000_beyond_12_final_without_recall.sql,
// beyond12__inconsistent in 20261205100100_beyond_12_supervisor_rpcs.sql), so the form can block "Save as Final" and say which field is
// wrong BEFORE it submits or queues. validate.test.ts reads the migration and fails if the required-at-Final lists or the span caps drift.
// Pure and client-safe.

import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import type { Beyond12Report } from './types'

/** Required at Final for both report types (field names are the database's). */
export const FINAL_REQUIRED_COMMON = ['guard_id', 'incident_date', 'post_assigned'] as const
/** The fields about the replacement guard. None filled and a reason given = no guard was recalled, and none of them is required. */
export const RECALL_FIELDS = ['recalled_guard_id', 'recalled_at', 'recalled_time_in_at', 'recalled_duty_end_at'] as const
/** Required at Final for a Beyond 12 report (RECALL_FIELDS unless no guard was recalled). */
export const FINAL_REQUIRED_BEYOND_12 = [
  ...RECALL_FIELDS,
  'regular_end_at',
  'time_out_at',
  'shift',
  'hazard_pay',
] as const
/** Required at Final for an Unmanned Post: reason and unmanned-from, plus the covering guard and covered-at ONLY together. */
export const FINAL_REQUIRED_UNMANNED = ['reason', 'unmanned_from_at', 'recalled_time_in_at', 'recalled_guard_id'] as const

/** Longest allowed gap between two connected Beyond 12 moments (and |recalled_at - regular_end_at|). */
export const MAX_BEYOND_12_SPAN_HOURS = 36
/** Longest an Unmanned post may stay uncovered. */
export const MAX_UNMANNED_SPAN_DAYS = 7

const HOUR_MS = 3600_000
const ms = (iso: string | null): number | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}
const blank = (v: string | null | undefined): boolean => (v ?? '').trim() === ''

/** SQL `ORDER BY ... COLLATE "C"`: plain code-unit order, which is JavaScript's default sort for these ASCII names. */
const sortedUnique = (fields: string[]): string[] => [...new Set(fields)].sort()

/** A Beyond 12 report on which no replacement guard was called: all four recalled fields blank and the reason given. */
export function noGuardRecalled(r: Pick<Beyond12Report, 'report_type' | 'reason' | (typeof RECALL_FIELDS)[number]>): boolean {
  return r.report_type === 'beyond_12_hours' && RECALL_FIELDS.every((f) => !r[f]) && !blank(r.reason)
}

/**
 * Does the report SAY nobody was recalled (its text, its page, the form's opening answer)? A Final says it by its blanks and reason. An
 * Initial's blanks may simply be still to follow, so it says it only when the supervisor answered No.
 */
export function saysNoGuardRecalled(
  r: Pick<Beyond12Report, 'stage' | 'no_guard_recalled' | 'report_type' | 'reason' | (typeof RECALL_FIELDS)[number]>,
): boolean {
  if (r.stage === 'final') return noGuardRecalled(r)
  return r.report_type === 'beyond_12_hours' && r.no_guard_recalled && RECALL_FIELDS.every((f) => !r[f])
}

function requiredAtFinal(r: Beyond12Report): string[] {
  const v: string[] = []
  if (!r.guard_id) v.push('guard_id')
  if (!r.incident_date) v.push('incident_date')
  if (blank(r.post_assigned)) v.push('post_assigned')
  if (r.report_type === 'beyond_12_hours') {
    if (!noGuardRecalled(r)) v.push(...RECALL_FIELDS.filter((f) => !r[f]))
    if (!r.regular_end_at) v.push('regular_end_at')
    if (!r.time_out_at) v.push('time_out_at')
    if (!r.shift) v.push('shift')
    if (r.hazard_pay === null || r.hazard_pay === undefined) v.push('hazard_pay')
  } else {
    if (blank(r.reason)) v.push('reason')
    if (!r.unmanned_from_at) v.push('unmanned_from_at')
    if (r.recalled_guard_id && !r.recalled_time_in_at) v.push('recalled_time_in_at')
    if (r.recalled_time_in_at && !r.recalled_guard_id) v.push('recalled_guard_id')
  }
  return v
}

/** The anchor's PHT date must be the incident date or the day after. */
function anchorOutsideIncident(anchorIso: string, incidentDate: string): boolean {
  const day = phtDateOf(anchorIso)
  return day < incidentDate || day > addDaysPHT(incidentDate, 1)
}

/**
 * Genuine dependencies between the values that ARE present, at any stage. Names the offending (later) field.
 * Beyond 12: time out >= regular end, recalled time in >= recalled at, duty end > time in, each within 36 h,
 * |recalled at - regular end| <= 36 h, regular end on the incident date or the day after.
 * Unmanned: covered at >= unmanned from (<= 7 days), unmanned from on the incident date or the day after.
 * Both: the recalled / covering guard is not the extending / absent guard; the shift is day or night.
 */
export function inconsistentFields(r: Beyond12Report): string[] {
  const v: string[] = []
  const cap = MAX_BEYOND_12_SPAN_HOURS * HOUR_MS
  if (r.recalled_guard_id && r.recalled_guard_id === r.guard_id) v.push('recalled_guard_id')
  if (r.shift !== null && r.shift !== 'day' && r.shift !== 'night') v.push('shift')
  if (r.report_type === 'beyond_12_hours') {
    const end = ms(r.regular_end_at)
    const out = ms(r.time_out_at)
    const recalled = ms(r.recalled_at)
    const timeIn = ms(r.recalled_time_in_at)
    const dutyEnd = ms(r.recalled_duty_end_at)
    if (r.regular_end_at && r.incident_date && end !== null && anchorOutsideIncident(r.regular_end_at, r.incident_date)) v.push('regular_end_at')
    if (out !== null && end !== null && (out < end || out - end > cap)) v.push('time_out_at')
    if (recalled !== null && end !== null && Math.abs(recalled - end) > cap) v.push('recalled_at')
    if (timeIn !== null && recalled !== null && (timeIn < recalled || timeIn - recalled > cap)) v.push('recalled_time_in_at')
    if (dutyEnd !== null && timeIn !== null && (dutyEnd <= timeIn || dutyEnd - timeIn > cap)) v.push('recalled_duty_end_at')
  } else {
    const from = ms(r.unmanned_from_at)
    const covered = ms(r.recalled_time_in_at)
    if (r.unmanned_from_at && r.incident_date && from !== null && anchorOutsideIncident(r.unmanned_from_at, r.incident_date)) v.push('unmanned_from_at')
    if (covered !== null && from !== null && (covered < from || covered - from > MAX_UNMANNED_SPAN_DAYS * 24 * HOUR_MS)) v.push('recalled_time_in_at')
  }
  return sortedUnique(v)
}

/**
 * What the database refuses at EVERY stage, an Initial included (beyond12_file / beyond12_update answer 'invalid' for either): the guard and
 * the incident date. Checked before an Initial is saved or queued, so an unsendable report is never held in the offline queue.
 */
export function missingAtAnyStage(r: Beyond12Report): string[] {
  const v: string[] = []
  if (!r.guard_id) v.push('guard_id')
  if (!r.incident_date) v.push('incident_date')
  return v
}

/**
 * Everything the database would refuse an INITIAL for, as the form can tell: the guard / date it always needs plus the inconsistent values.
 * Each field once, sorted like the database's `missing` list.
 */
export function problemsAtInitial(r: Beyond12Report): string[] {
  return sortedUnique([...missingAtAnyStage(r), ...inconsistentFields(r)])
}

/**
 * Everything the database would refuse a FINAL for: the required-at-Final fields that are blank plus the inconsistent ones,
 * each field once, sorted exactly as the database sorts its `missing` list. Empty = the report can be saved as Final.
 */
export function missingFinal(r: Beyond12Report): string[] {
  return sortedUnique([...requiredAtFinal(r), ...inconsistentFields(r)])
}
