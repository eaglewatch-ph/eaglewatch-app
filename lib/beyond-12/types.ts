// Client-safe shapes for the Beyond 12 / Unmanned Post supervisor report. Pure types: no runtime, no imports.

export type Beyond12ReportType = 'beyond_12_hours' | 'unmanned_post'
export type Beyond12Stage = 'initial' | 'final'
export type Beyond12Shift = 'day' | 'night'

/**
 * One report as the form, the text builder and `missingFinal` see it. Clock moments are ISO instants (timestamptz);
 * names are what the text prints, ids are what the database checks (`guard_id`, `recalled_guard_id`).
 *
 * For an Unmanned Post: `guard_*` is the absent guard, `recalled_guard_*` the covering guard (optional),
 * `recalled_time_in_at` when the covering guard took the post, `post_assigned` the post left empty.
 */
export type Beyond12Report = {
  id?: string
  report_type: Beyond12ReportType
  stage: Beyond12Stage
  guard_id: string | null
  guard_name: string | null
  detachment_name: string | null
  /** PHT calendar date, YYYY-MM-DD. */
  incident_date: string
  shift: Beyond12Shift | null
  post_assigned: string | null
  reason: string | null
  regular_end_at: string | null
  time_out_at: string | null
  recalled_guard_id: string | null
  recalled_guard_name: string | null
  recalled_at: string | null
  recalled_time_in_at: string | null
  recalled_duty_end_at: string | null
  unmanned_from_at: string | null
  hazard_pay: boolean | null
  reported_by_name: string | null
  /** The supervisor answered "No guard was recalled". What a Final says follows from the report itself: read it through saysNoGuardRecalled. */
  no_guard_recalled: boolean
}
