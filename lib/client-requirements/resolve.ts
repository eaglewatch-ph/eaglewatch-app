import { REQUIREMENT_UNITS, type RequirementColumn, type RequirementUnitId, type RequirementValues } from './fields'

// The effective value of a requirement: the detachment's own, else the client's, else not set. Pure, so every reader shares one rule.

/** Blank text counts as unset; 0, false and "None" are values. */
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null)
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)
/** PostgREST may return a numeric as a string. */
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export function toRequirementValues(raw: Record<string, unknown>): RequirementValues {
  return {
    ojt_days: num(raw.ojt_days),
    ojt_allowance: bool(raw.ojt_allowance),
    additional_req: text(raw.additional_req),
    final_interview_by: text(raw.final_interview_by),
    min_years_experience: num(raw.min_years_experience),
    height_req: text(raw.height_req),
    lady_guard_required: bool(raw.lady_guard_required),
    lg_height_req: text(raw.lg_height_req),
    education_req: text(raw.education_req),
    uniform_type: text(raw.uniform_type),
    iot_required: bool(raw.iot_required),
    ppe_exposed: bool(raw.ppe_exposed),
  }
}

export function resolveRequirements(
  client: RequirementValues | null,
  own: RequirementValues,
): { values: RequirementValues; sources: Record<RequirementUnitId, 'detachment' | 'client' | null> } {
  const mine = toRequirementValues(own)
  const theirs = toRequirementValues(client ?? {})
  const values = toRequirementValues({})
  const sources = {} as Record<RequirementUnitId, 'detachment' | 'client' | null>
  for (const unit of REQUIREMENT_UNITS) {
    // The unit's first column decides which side the whole unit comes from: a lady-guard flag brings its height with it.
    const lead: RequirementColumn = unit.columns[0]
    const source = mine[lead] !== null ? 'detachment' : theirs[lead] !== null ? 'client' : null
    sources[unit.id] = source
    if (!source) continue
    const from = source === 'detachment' ? mine : theirs
    for (const column of unit.columns) (values as Record<RequirementColumn, unknown>)[column] = from[column]
  }
  return { values, sources }
}

/** For readers that fetch only the uniform. */
export function effectiveUniform(client: RequirementValues | null | undefined, own: string | null | undefined): string | null {
  return text(own) ?? text(client?.uniform_type)
}

/** For readers that fetch only the minimum years. */
export function effectiveMinYears(client: RequirementValues | null | undefined, own: number | string | null | undefined): number | null {
  return num(own) ?? num(client?.min_years_experience)
}
