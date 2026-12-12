// The write-only-changed-fields protocol shared by every narrative writer
// (spec §5.2). Pure; used by server actions.
//
//  1. A field participates only if its control is present in the form.
//  2. Each participating control posts `__base_<field>` (the value it was
//     seeded with); the form posts `__narrative_rev`.
//  3. Values are normalised the way the actions already store them
//     (`value || null` — '' ⇒ null, no trimming).
//  4. A participating field is written only if submitted ≠ base.
//  5. If anything changed, the caller filters its single UPDATE on
//     narrative_rev = expectedRev and requires exactly one row back.
import type { NarrativeField, NarrativeValues } from './narrative-fields'

export const NARRATIVE_OUT_OF_DATE_MESSAGE = 'This page is out of date — reload it and try again.'

export type NarrativePatch =
  | { ok: true; changed: NarrativeValues; expectedRev: number | null }
  | { ok: false; error: string }

export function normalizeNarrativeValue(v: FormDataEntryValue | string | null | undefined): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}

export function buildNarrativePatch(formData: FormData, fields: readonly NarrativeField[]): NarrativePatch {
  const changed: NarrativeValues = {}
  for (const field of fields) {
    if (!formData.has(field)) continue
    const baseKey = `__base_${field}`
    if (!formData.has(baseKey)) return { ok: false, error: NARRATIVE_OUT_OF_DATE_MESSAGE }
    const submitted = normalizeNarrativeValue(formData.get(field))
    const base = normalizeNarrativeValue(formData.get(baseKey))
    if (submitted !== base) changed[field] = submitted
  }
  if (Object.keys(changed).length === 0) return { ok: true, changed, expectedRev: null }

  const revRaw = formData.get('__narrative_rev')
  const rev = typeof revRaw === 'string' && /^\d+$/.test(revRaw) ? Number(revRaw) : NaN
  if (!Number.isSafeInteger(rev)) return { ok: false, error: NARRATIVE_OUT_OF_DATE_MESSAGE }
  return { ok: true, changed, expectedRev: rev }
}
