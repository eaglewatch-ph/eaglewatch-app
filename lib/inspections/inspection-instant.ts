/**
 * The moment a store was INSPECTED, as an ISO string, for "last inspected / overdue / inspected in the last N days" views.
 *
 * sa_inspections_sp / sa_inspections_planet_sports_sp carry a generated `inspected_at` (migration 20261105100000): the visit
 * START (visit_date + start_time, PHT) for a dated row, submitted_at for a legacy row. That is the instant SA payroll credits,
 * so recency views must agree with it: a visit made Monday and filed Thursday is Monday's inspection.
 * The DET tables (sa_inspections_det, sa_inspections_planet_sports_det) carry it too (20261218100000, visit_date + time_in): a det row
 * the backfill could not date falls back to submitted_at, exactly like a legacy SP row.
 *
 * The SP list pages' period chips, custom range and duty-window pre-filter, the sound-off duty cards and the score trend read this
 * instant too. Purely "filed" displays (the table's "Filed" line, the CSV's Filed column, counts of reports filed) keep submitted_at.
 */
export function inspectionInstant(r: { inspected_at?: string | null; submitted_at: string }): string {
  return r.inspected_at ?? r.submitted_at
}

/** inspectionInstant as epoch ms (compare instants numerically: PostgREST timestamptz strings from different sources
 *  can differ in fractional digits / offset spelling, so string comparison is not safe). */
export function inspectionInstantMs(r: { inspected_at?: string | null; submitted_at: string }): number {
  return Date.parse(inspectionInstant(r))
}
