// lib/experience/prior.ts
// Pure helpers over employee_prior_employment rows. Client-safe (no server
// deps) — shared by the profile card, header chip wiring, and edit-form editor.
import { sumMergedDays } from './intervals'
import type { Interval } from './types'

/** Plain row shape from employee_prior_employment — RSC-serializable. */
export type PriorEmploymentRow = {
  id: string
  employer_name: string
  position: string | null
  start_date: string | null
  end_date: string | null
  is_security_role: boolean
  notes: string | null
}

/**
 * A row counts toward outside experience only when BOTH dates are present
 * (spec §1); reversed dates are defensively excluded (the DB CHECK already
 * blocks them). ISO YYYY-MM-DD strings compare correctly lexicographically.
 */
export function isCountable(row: Pick<PriorEmploymentRow, 'start_date' | 'end_date'>): boolean {
  return row.start_date != null && row.end_date != null && row.end_date >= row.start_date
}

/**
 * Total outside days across rows: countable rows only, merged among
 * themselves before summing (mirrors the out_ivals branch of
 * v_guard_experience_days).
 */
export function outsideDaysFromRows(rows: PriorEmploymentRow[]): number {
  const intervals: Interval[] = rows
    .filter(isCountable)
    .map(r => ({ start: r.start_date as string, end: r.end_date as string }))
  return sumMergedDays(intervals)
}
