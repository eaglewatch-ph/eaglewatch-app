import type { SheetRow } from './types'

// The one typed mapping of sheet specs to detachments columns. The preview, the RPC payload and (PR 2) the differences engine all
// read it, so "equal" means the same thing everywhere. A sheet value of undefined means "the sheet is blank here": never compared,
// never imported. false and 0 are real values.

export type ImportField =
  | 'batch_id' | 'reliever_ratio' | 'min_years_experience' | 'height_req' | 'lady_guard_required' | 'lg_height_req'
  | 'education_req' | 'uniform_type' | 'ppe_exposed' | 'ojt_allowance' | 'additional_req' | 'final_interview_by' | 'ojt_days'

export type FieldValue = string | number | boolean

export const EDUCATION_ORDER = ['HS', '1st Yr', '2nd Yr', '3rd Yr', '4th Yr'] as const

type FieldDef = {
  field: ImportField
  label: string
  /** The sheet's value for this field, or undefined for "blank, no change". batch_id is resolved by the caller (needs the batch lookup). */
  sheet: (row: SheetRow) => FieldValue | undefined
  /** Equality of a sheet value against the app's stored value. */
  equals: (sheet: FieldValue, app: unknown) => boolean
}

const text = (a: unknown): string => (typeof a === 'string' ? a.trim().toLowerCase() : '')
const eqText = (s: FieldValue, a: unknown) => text(s) === text(a)
const eqBool = (s: FieldValue, a: unknown) => a === s
const eqNum = (s: FieldValue, a: unknown) => a !== null && a !== undefined && a !== '' && Number(a) === Number(s)

/** 'HS, 3rd Yr' and ['3rd Yr','HS'] are the same set of levels. */
export function educationSet(v: string | readonly string[] | null | undefined): string[] {
  const parts = Array.isArray(v) ? [...v] : typeof v === 'string' ? v.split(',') : []
  return parts.map((p) => String(p).trim().toLowerCase()).filter(Boolean).sort()
}
const eqEducation = (s: FieldValue, a: unknown) => {
  const x = educationSet(String(s))
  const y = educationSet(typeof a === 'string' ? a : null)
  return x.length === y.length && x.every((v, i) => v === y[i])
}

export function joinEducation(levels: readonly string[]): string {
  return EDUCATION_ORDER.filter((l) => levels.includes(l)).join(', ')
}

const nn = <T>(v: T | null | undefined): T | undefined => (v === null || v === undefined ? undefined : v)

export const IMPORT_FIELDS: FieldDef[] = [
  { field: 'batch_id', label: 'Payroll batch', sheet: () => undefined, equals: () => false },
  { field: 'reliever_ratio', label: 'Reliever ratio', sheet: (r) => nn(r.relieverRatio), equals: eqText },
  { field: 'min_years_experience', label: 'Minimum years of experience', sheet: (r) => nn(r.specs.experienceYears), equals: eqNum },
  { field: 'height_req', label: 'Height (SG)', sheet: (r) => nn(r.specs.heightSg), equals: eqText },
  { field: 'lady_guard_required', label: 'Lady guard required', sheet: (r) => nn(r.specs.ladyGuardRequired), equals: eqBool },
  { field: 'lg_height_req', label: 'Height (LG)', sheet: (r) => nn(r.specs.heightLg), equals: eqText },
  { field: 'education_req', label: 'Education', sheet: (r) => (r.specs.education ? joinEducation(r.specs.education) : undefined), equals: eqEducation },
  { field: 'uniform_type', label: 'Uniform', sheet: (r) => nn(r.specs.uniform), equals: eqText },
  { field: 'ppe_exposed', label: 'PPE / exposed post', sheet: (r) => nn(r.specs.ppeExposed), equals: eqBool },
  { field: 'ojt_allowance', label: 'OJT allowance', sheet: (r) => nn(r.specs.ojtAllowance), equals: eqBool },
  { field: 'additional_req', label: 'Additional requirements interview', sheet: (r) => nn(r.specs.additionalInterview), equals: eqText },
  { field: 'final_interview_by', label: 'Final interview by', sheet: (r) => nn(r.specs.finalInterviewBy), equals: eqText },
  { field: 'ojt_days', label: 'OJT days', sheet: (r) => nn(r.specs.ojtDays), equals: eqNum },
]

/** What an explicit N/A means as a value: 0 for a number, the word "None" for text. */
export const noneValue = (f: ImportField): FieldValue => (f === 'ojt_days' || f === 'min_years_experience' ? 0 : 'None')

export const IMPORT_FIELD_KEYS: ImportField[] = IMPORT_FIELDS.map((f) => f.field)
export const fieldDef = (f: ImportField): FieldDef => IMPORT_FIELDS.find((d) => d.field === f)!

// ---- compare-only fields (never imported): shift times and the supervisor's day off. Only the daily check reads these.

export type CompareOnlyField = 'duty_ds_start' | 'duty_ns_end' | 'supervisor_day_off'

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const

/** The sheet's day-off cell as a set of the app's values: 'none' = [], 'Sat, Sun' = [saturday, sunday], 'Standard' = [standard]; undefined when a word is not one we know (never compared). */
export function dayOffSet(cell: string | null): string[] | undefined {
  if (cell === null) return undefined
  if (cell === 'none') return []
  const out: string[] = []
  for (const raw of cell.split(/[,;/&]|\band\b/i)) {
    const t = raw.trim().toLowerCase()
    if (!t) continue
    if (t === 'standard') out.push('standard')
    else {
      // The whole word: a day name or a 3+ letter prefix of one ('Sat-Sun' and 'Monthly' are not days we know, so the cell is never compared).
      const word = t.replace(/\.$/, '')
      const day = WEEKDAYS.find((d) => word.length >= 3 && d.startsWith(word))
      if (!day) return undefined
      out.push(day)
    }
  }
  return [...new Set(out)].sort()
}

type CompareDef = {
  field: CompareOnlyField
  label: string
  /** The sheet's value (raw, for `equals`) and how it reads on the page; undefined = blank or not understood, not compared. */
  sheet: (row: SheetRow) => { value: string | string[]; shown: string } | undefined
  equals: (sheet: string | string[], app: unknown) => boolean
  show: (app: unknown) => string | null
}

const hhmm = (a: unknown) => (typeof a === 'string' ? a.slice(0, 5) : '')

export const COMPARE_ONLY_FIELDS: CompareDef[] = [
  { field: 'duty_ds_start', label: 'Day shift starts', sheet: (r) => (r.dsIn ? { value: r.dsIn, shown: r.dsIn } : undefined), equals: (s, a) => hhmm(a) === s, show: (a) => hhmm(a) || null },
  { field: 'duty_ns_end', label: 'Night shift ends', sheet: (r) => (r.nsOut ? { value: r.nsOut, shown: r.nsOut } : undefined), equals: (s, a) => hhmm(a) === s, show: (a) => hhmm(a) || null },
  {
    field: 'supervisor_day_off',
    label: 'Supervisor day off',
    sheet: (r) => {
      const set = dayOffSet(r.supervisorDayOff)
      return set === undefined ? undefined : { value: set, shown: set.length ? set.join(', ') : 'none' }
    },
    // A set compare: an app value of null and a sheet "none" are both the empty set.
    equals: (s, a) => {
      const x = [...(Array.isArray(s) ? s : [])].sort()
      const y = (Array.isArray(a) ? [...a] : []).map((v) => String(v).toLowerCase()).sort()
      return x.length === y.length && x.every((v, i) => v === y[i])
    },
    show: (a) => (Array.isArray(a) && a.length ? a.join(', ') : null),
  },
]
