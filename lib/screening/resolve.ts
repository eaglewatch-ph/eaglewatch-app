import type { RawScreeningCriteria, ResolvedScreeningCriteria, CriteriaField, CriteriaSource } from './types'
const FIELDS: CriteriaField[] = ['min_age', 'max_age', 'min_height_cm', 'min_education']
/**
 * Merge a client-default row and a detachment-override row field-by-field.
 * Detachment value wins per field when non-null; otherwise the client default applies.
 * `extra` shallow-merges (detachment keys win). Records provenance.
 */
export function resolveScreeningCriteria(
  client: RawScreeningCriteria | null,
  detachment: RawScreeningCriteria | null,
): ResolvedScreeningCriteria {
  const sources = {} as Record<CriteriaField, CriteriaSource>
  const out: Record<CriteriaField, number | string | null> = {
    min_age: null, max_age: null, min_height_cm: null, min_education: null,
  }
  for (const f of FIELDS) {
    const dv = detachment?.[f] ?? null
    const cv = client?.[f] ?? null
    if (dv != null) { out[f] = dv; sources[f] = 'detachment' }
    else if (cv != null) { out[f] = cv; sources[f] = 'client' }
    else { out[f] = null; sources[f] = null }
  }
  return {
    min_age: out.min_age as number | null,
    max_age: out.max_age as number | null,
    min_height_cm: out.min_height_cm as number | null,
    min_education: out.min_education as string | null,
    extra: { ...(client?.extra ?? {}), ...(detachment?.extra ?? {}) },
    sources,
  }
}
