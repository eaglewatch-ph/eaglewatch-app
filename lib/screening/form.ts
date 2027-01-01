import { feetInchesToCm } from './height'
import { educationRank } from './education'
export interface ScreeningPatch {
  min_age: number | null
  max_age: number | null
  min_height_cm: number | null
  min_education: string | null
}
function intOrNull(v: FormDataEntryValue | null): number | null {
  if (v == null) return null
  const s = String(v).trim()
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? Math.trunc(n) : null
}
/** Returns n only when it is a valid age (0–100 inclusive), otherwise null. */
function clampAge(n: number | null): number | null {
  return n != null && n >= 0 && n <= 100 ? n : null
}
/** Pure: read the screen_* fields out of a FormData into a normalized patch. */
export function parseScreeningForm(fd: FormData): ScreeningPatch {
  const ftRaw = intOrNull(fd.get('screen_min_height_ft'))
  const inchRaw = intOrNull(fd.get('screen_min_height_in'))
  const ft = ftRaw != null && ftRaw >= 0 ? ftRaw : null
  const inch = inchRaw != null && inchRaw >= 0 ? inchRaw : null
  const eduRaw = String(fd.get('screen_min_education') ?? '').trim()
  const min_education = eduRaw !== '' && educationRank(eduRaw) != null ? eduRaw : null
  const rawHeightCm = ft != null ? feetInchesToCm(ft, inch) : null
  return {
    min_age: clampAge(intOrNull(fd.get('screen_min_age'))),
    max_age: clampAge(intOrNull(fd.get('screen_max_age'))),
    min_height_cm: rawHeightCm != null && rawHeightCm > 0 ? rawHeightCm : null,
    min_education,
  }
}
/** The columns two patches disagree on. */
export function changedScreeningColumns(a: ScreeningPatch, b: ScreeningPatch): (keyof ScreeningPatch)[] {
  return (Object.keys(b) as (keyof ScreeningPatch)[]).filter((k) => a[k] !== b[k])
}

export function screeningPatchIsEmpty(p: ScreeningPatch): boolean {
  return p.min_age == null && p.max_age == null && p.min_height_cm == null && p.min_education == null
}
