// The narrative ("5W+H") columns that the AI grammar check reads and that the
// narrative_rev counter protects (spec §3). Pure and client-safe.
//
// UIR `when_text` is deliberately NOT a narrative field: the SA review form
// renders it as a datetime-local picker, so it is a value, not prose.

export const CI_NARRATIVE_FIELDS = [
  'who_text', 'what_text', 'when_text', 'where_text', 'why_text', 'how_text',
  'investigation_result', 'actions_taken', 'recommendation',
] as const

export const UIR_NARRATIVE_FIELDS = [
  'who_text', 'what_text', 'where_text', 'why_text', 'how_text', 'actions_taken',
] as const

export type ReportKind = 'ci' | 'uir'
export type CiNarrativeField = (typeof CI_NARRATIVE_FIELDS)[number]
export type UirNarrativeField = (typeof UIR_NARRATIVE_FIELDS)[number]
export type NarrativeField = CiNarrativeField | UirNarrativeField
export type NarrativeValues = Partial<Record<NarrativeField, string | null>>

export const NARRATIVE_FIELD_LABELS: Record<NarrativeField, string> = {
  who_text: 'WHO',
  what_text: 'WHAT',
  when_text: 'WHEN',
  where_text: 'WHERE',
  why_text: 'WHY',
  how_text: 'HOW',
  investigation_result: 'Result of Investigation',
  actions_taken: 'Actions Taken',
  recommendation: 'Recommendation',
}

export function narrativeFieldsFor(kind: ReportKind): readonly NarrativeField[] {
  return kind === 'ci' ? CI_NARRATIVE_FIELDS : UIR_NARRATIVE_FIELDS
}

export function isNarrativeFieldFor(kind: ReportKind, field: string): field is NarrativeField {
  return (narrativeFieldsFor(kind) as readonly string[]).includes(field)
}

export function isReportKind(v: unknown): v is ReportKind {
  return v === 'ci' || v === 'uir'
}

/** Plain (server- and client-safe) — never import a helper from a 'use client' module into a Server Component. */
export function pickNarrativeValues(row: object, fields: readonly NarrativeField[]): NarrativeValues {
  const r = row as Record<string, unknown>
  const out: NarrativeValues = {}
  for (const f of fields) out[f] = (r[f] as string | null | undefined) ?? null
  return out
}
