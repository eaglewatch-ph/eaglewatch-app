import { REQUIREMENT_COLUMNS, REQUIREMENT_UNITS, type RequirementColumn, type RequirementUnitId, type RequirementValues } from './fields'

// A requirement form's fields (each named after its column) as values, for the client's editor and the detachment form. Client-safe.

/** What the controls hold: one string per column, '' = blank (on a detachment: same as client). */
export type RequirementInputs = Record<RequirementColumn, string>

/** The hidden field holding the values an edit form opened with (JSON). */
export const OPENED_FIELD = 'requirements_opened'

const NUMBERS: readonly RequirementColumn[] = ['ojt_days', 'min_years_experience']
const FLAGS: readonly RequirementColumn[] = ['ojt_allowance', 'lady_guard_required', 'iot_required', 'ppe_exposed']

const blank = (v: unknown): boolean => v === null || v === undefined || (typeof v === 'string' && v.trim() === '')

/** Line endings as the control sends them: a textarea's become CRLF on the way to the server, a one-line input drops them. */
const tidy = (column: RequirementColumn, v: string): string =>
  (column === 'additional_req' ? v.replace(/\r\n?/g, '\n') : v.replace(/[\r\n]/g, '')).trim()

/**
 * Typed values from a form, its inputs or a stored row, UNCHECKED: a number that is not one stays NaN (never a silent blank). The LG height
 * exists only under a lady-guard Yes.
 */
export function readRequirementValues(get: (column: RequirementColumn) => unknown): RequirementValues {
  const out: Record<string, unknown> = {}
  for (const column of REQUIREMENT_COLUMNS) {
    const v = get(column)
    if (FLAGS.includes(column)) out[column] = v === true || v === 'true' ? true : v === false || v === 'false' ? false : null
    else if (blank(v)) out[column] = null
    else out[column] = NUMBERS.includes(column) ? Number(v) : tidy(column, String(v)) || null
  }
  if (out.lady_guard_required !== true) out.lg_height_req = null
  return out as RequirementValues
}

export function toRequirementInputs(values: RequirementValues): RequirementInputs {
  return Object.fromEntries(REQUIREMENT_COLUMNS.map((c) => [c, values[c] === null ? '' : String(values[c])])) as RequirementInputs
}

/** The values the edit form opened with, or null when the post carries none (a page loaded before this field existed). */
export function readOpenedRequirements(fd: FormData): RequirementValues | null {
  let raw: unknown
  try {
    raw = JSON.parse(String(fd.get(OPENED_FIELD) ?? ''))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || REQUIREMENT_COLUMNS.some((c) => !(c in raw))) return null
  const row = raw as Record<string, unknown>
  return readRequirementValues((c) => row[c])
}

/** The posted values, with `units` (the ones about to be written; all by default) checked for type and range. */
export function parseRequirementValues(
  fd: FormData,
  units: readonly RequirementUnitId[] = REQUIREMENT_UNITS.map((u) => u.id),
  /** The blank choice's name in the yes / no error: a client has no one to follow. */
  blankChoice = 'Same as client',
): { values: RequirementValues } | { error: string } {
  const values = readRequirementValues((c) => fd.get(c))
  const { ojt_days: ojt, min_years_experience: years } = values
  if (units.includes('ojt_days') && ojt !== null && !(Number.isInteger(ojt) && ojt >= 0 && ojt <= 60)) {
    return { error: 'OJT days must be a whole number from 0 to 60.' }
  }
  if (units.includes('min_years_experience') && years !== null && !(Number.isFinite(years) && years >= 0)) {
    return { error: 'Min. years experience must be a non-negative number.' }
  }
  for (const unit of REQUIREMENT_UNITS) {
    const column = unit.columns[0]
    if (units.includes(unit.id) && FLAGS.includes(column) && !blank(fd.get(column)) && values[column] === null) {
      return { error: `${unit.label}: choose Yes, No or ${blankChoice}.` }
    }
  }
  return { values }
}
