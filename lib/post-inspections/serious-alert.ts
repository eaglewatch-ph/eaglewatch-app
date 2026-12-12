// lib/post-inspections/serious-alert.ts
// PURE. Selects newly-created serious findings (so a re-scan never re-alerts)
// and composes the immediate-alert message. No I/O.
import type { DerivedFinding } from './findings'

/** Serious derived findings whose dedupe_key is not already in the DB. */
export function newSeriousFindings(derived: DerivedFinding[], existingKeys: Set<string>): DerivedFinding[] {
  return derived.filter((d) => d.severity === 'serious' && !existingKeys.has(d.dedupeKey))
}

export function buildSeriousAlertMessage(
  detachmentName: string, areaLabel: string, findings: DerivedFinding[],
): { title: string; body: string } {
  const first = findings[0]?.title ?? 'Serious finding'
  const n = findings.length
  return {
    title: `Serious inspection finding — ${detachmentName}`,
    body: `${n} serious finding${n === 1 ? '' : 's'} at ${areaLabel}: ${first}${n > 1 ? ` (+${n - 1} more)` : ''}. Open Post Inspections → Findings.`,
  }
}
