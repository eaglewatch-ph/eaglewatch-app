/** A raw screening_criteria DB row (client-default OR detachment-override). */
export interface RawScreeningCriteria {
  id: string
  client_id: string | null
  detachment_id: string | null
  min_age: number | null
  max_age: number | null
  min_height_cm: number | null
  min_education: string | null
  extra: Record<string, unknown>
}
export type CriteriaField = 'min_age' | 'max_age' | 'min_height_cm' | 'min_education'
export type CriteriaSource = 'detachment' | 'client' | null
/** Merged criteria + per-field provenance for "inherited from client" UI. */
export interface ResolvedScreeningCriteria {
  min_age: number | null
  max_age: number | null
  min_height_cm: number | null
  min_education: string | null
  extra: Record<string, unknown>
  sources: Record<CriteriaField, CriteriaSource>
}
/** Minimal employee shape the comparator needs (all already exist on employees). */
export interface ScreenableEmployee {
  birth_date: string | null
  height_feet: number | null
  height_inches: number | null
  educational_attainment: string | null
}
export type ScreeningCheckKey = 'age' | 'height' | 'education'
export interface ScreeningFieldResult {
  key: ScreeningCheckKey
  applicable: boolean
  pass: boolean
  dataMissing: boolean
  required: string | null
  actual: string | null
  reason: string | null
}
export interface ScreeningResult {
  pass: boolean
  results: ScreeningFieldResult[]
  failures: ScreeningFieldResult[]
}
