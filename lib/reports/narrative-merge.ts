// Pure helpers keeping a form's hidden bases, its visible textareas and its
// draft consistent (spec §5.2). Values compare after the protocol's
// normalisation ('' ⇒ null).
import type { NarrativeField, NarrativeValues } from './narrative-fields'

export type NarrativeSnapshot = { rev: number; values: NarrativeValues }
export type NarrativeDraftData = { rev: number; texts: NarrativeValues }

const norm = (v: string | null | undefined): string | null => (v === undefined || v === null || v === '' ? null : v)

/** Can the form move from `current` to `next`, given the fields the user is editing? */
export function planAdopt(
  current: NarrativeSnapshot, dirty: ReadonlySet<NarrativeField>, next: NarrativeSnapshot, fields: readonly NarrativeField[],
): { advance: boolean; reconcile: NarrativeField[]; conflicts: NarrativeField[] } {
  if (next.rev <= current.rev) return { advance: false, reconcile: [], conflicts: [] }
  const changed = fields.filter((f) => norm(next.values[f]) !== norm(current.values[f]))
  const conflicts = changed.filter((f) => dirty.has(f))
  if (conflicts.length > 0) return { advance: false, reconcile: [], conflicts }
  return { advance: true, reconcile: changed, conflicts: [] }
}

/** Validate a stored narrative draft; anything unexpected (incl. old formats) ⇒ null. */
export function parseNarrativeDraft(raw: unknown, fields: readonly NarrativeField[]): NarrativeDraftData | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as { rev?: unknown; texts?: unknown }
  if (typeof r.rev !== 'number' || !Number.isSafeInteger(r.rev) || r.rev < 0) return null
  if (typeof r.texts !== 'object' || r.texts === null) return null
  const texts: NarrativeValues = {}
  for (const f of fields) {
    const v = (r.texts as Record<string, unknown>)[f]
    if (v === undefined) continue
    if (typeof v !== 'string') return null
    texts[f] = v
  }
  return { rev: r.rev, texts }
}
