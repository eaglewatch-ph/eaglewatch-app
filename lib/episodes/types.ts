/**
 * One row in public.employee_employment_episodes.  See spec at
 * docs/superpowers/specs/2026-05-28-employee-employment-episodes-design.md.
 */
export type EmploymentEpisode = {
  id: string
  employee_id: string
  guard_code: string | null
  start_date: string | null   // ISO date
  end_date: string | null     // ISO date
  exit_reason:
    | 'resigned'
    | 'dismissed'
    | 'backout'
    | 'awol_permanent'
    | 'deceased'
    | 'unknown_legacy'
    | null
  detachment_id: string | null
  position: string | null
  source: 'movement' | 'xls_import' | 'manual' | 'legacy_array' | 'backfill_201'
  notes: string | null
  created_at: string
  created_by: string | null
}

/**
 * EmploymentEpisode + computed display context for the profile timeline.
 *
 * `episode_for_name` is the full_name of the employees row this episode
 * belongs to — which may NOT be the profile's current employee, in the
 * typo-pair case where episodes are joined via person_group_id.
 *
 * `detachment_name` falls back to the current employees.detachment_id's
 * name for OPEN episodes (which carry detachment_id=NULL by design).
 */
export type EpisodeWithContext = EmploymentEpisode & {
  detachment_name: string | null
  episode_for_name: string
}

/** Canonical list of "terminal" statuses that close an episode. */
export const TERMINAL_STATUSES = [
  'resigned',
  'dismissed',
  'backout',
  'awol_permanent',
  'deceased',
] as const
