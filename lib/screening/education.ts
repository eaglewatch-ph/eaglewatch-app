// Canonical ordered list of educational attainment values (ascending).
// Source of truth for BOTH the employee form select AND screening criteria.
export const EDUCATION_LEVELS = [
  'Highschool Graduate','1st yr college','2nd yr college','3rd yr college',
  '4th yr college','College Graduate','Post Graduate',
] as const
export type EducationLevel = (typeof EDUCATION_LEVELS)[number]
/** Ordinal rank (0-based) of an attainment value, or null if unknown/empty. */
export function educationRank(value: string | null | undefined): number | null {
  if (!value) return null
  const i = (EDUCATION_LEVELS as readonly string[]).indexOf(value)
  return i === -1 ? null : i
}
