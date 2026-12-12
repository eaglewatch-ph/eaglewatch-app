// Pure v2 recovery-store shape + merge for the read-only recovery panel
// (spec §17.3.2 — every distinct draft/legacy text kept, never last-write-wins).
import type { NarrativeField } from '@/lib/reports/narrative-fields'

export type RecoverySource = 'earlier_draft' | 'later_draft' | 'recovered'
export type RecoveryEntry = { text: string; source: RecoverySource; savedAt: number }
export type RecoveryV2 = { v: 2; entries: Partial<Record<NarrativeField, RecoveryEntry[]>> }

/** One candidate text a caller wants recorded for a field. Pass legacy
 * additions before stale-own-draft additions to keep "legacy first" in the
 * resulting list — mergeRecovery preserves call order. */
export type RecoveryAddition = { field: NarrativeField; text: string; source: RecoverySource; savedAt: number }

const EMPTY: RecoveryV2 = { v: 2, entries: {} }

/** Parse a stored recovery record of either shape into v2. Anything
 * unrecognised -> empty v2 (never null - callers always have a base to merge
 * onto). `recordSavedAt` backfills entries a v1 record didn't carry a
 * timestamp for (the envelope's own savedAt is the best available proxy). */
export function parseRecoveryV2(raw: unknown, fields: readonly NarrativeField[], recordSavedAt: number): RecoveryV2 {
  if (typeof raw !== 'object' || raw === null) return EMPTY
  const r = raw as { v?: unknown; entries?: unknown; texts?: unknown }

  if (r.v === 2) {
    if (typeof r.entries !== 'object' || r.entries === null) return EMPTY
    const entries: RecoveryV2['entries'] = {}
    for (const f of fields) {
      const list = (r.entries as Record<string, unknown>)[f]
      if (!Array.isArray(list)) continue
      const out: RecoveryEntry[] = []
      for (const item of list) {
        if (typeof item !== 'object' || item === null) continue
        const e = item as { text?: unknown; source?: unknown; savedAt?: unknown }
        if (typeof e.text !== 'string' || e.text.trim() === '') continue
        const source: RecoverySource = e.source === 'earlier_draft' || e.source === 'later_draft' ? e.source : 'recovered'
        const savedAt = typeof e.savedAt === 'number' ? e.savedAt : recordSavedAt
        out.push({ text: e.text, source, savedAt })
      }
      if (out.length > 0) entries[f] = out
    }
    return { v: 2, entries }
  }

  // v1: { texts }
  if (typeof r.texts === 'object' && r.texts !== null) {
    const entries: RecoveryV2['entries'] = {}
    for (const f of fields) {
      const v = (r.texts as Record<string, unknown>)[f]
      if (typeof v === 'string' && v.trim() !== '') entries[f] = [{ text: v, source: 'recovered', savedAt: recordSavedAt }]
    }
    return { v: 2, entries }
  }
  return EMPTY
}

/** Append every addition not already listed for its field (by exact text
 * match - identical texts collapse). Order is preserved as given, so callers
 * that want "legacy first" push legacy additions before stale ones. Returns
 * `changed: false` when nothing new was added, so a caller can skip a write
 * entirely (idempotence: "a second reload adds nothing"). */
export function mergeRecovery(existing: RecoveryV2, additions: readonly RecoveryAddition[]): { next: RecoveryV2; changed: boolean } {
  const entries: RecoveryV2['entries'] = {}
  for (const [f, list] of Object.entries(existing.entries)) entries[f as NarrativeField] = [...(list ?? [])]
  let changed = false
  for (const a of additions) {
    if (a.text.trim() === '') continue
    const list = entries[a.field] ?? []
    if (list.some((e) => e.text === a.text)) continue
    entries[a.field] = [...list, { text: a.text, source: a.source, savedAt: a.savedAt }]
    changed = true
  }
  return { next: { v: 2, entries }, changed }
}
