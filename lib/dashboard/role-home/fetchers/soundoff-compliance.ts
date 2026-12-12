import { getDetachmentsSoundoffCompliance7d } from '@/lib/detachment-health/soundoff-compliance'

export type PerDetCompliance = { detachmentId: string; pct: number | null }
export type ComplianceRollup = { participating: number; avgPct: number | null; sitesBelowBar: number }

export const COMPLIANCE_BAR = 70

/** Pure: roll up per-detachment 7-day sound-off compliance (guards started vs authorised posts, see
 *  getDetachmentSoundoffCompliance7d).
 *  `participating` = sites on the sound-off system (non-null pct);
 *  `avgPct` = mean % across them; `sitesBelowBar` = participating sites under the bar. */
export function summarizeCompliance(rows: PerDetCompliance[], bar = COMPLIANCE_BAR): ComplianceRollup {
  const participating = rows.filter((r): r is { detachmentId: string; pct: number } => r.pct !== null)
  const n = participating.length
  const avgPct = n === 0 ? null : Math.round(participating.reduce((s, r) => s + r.pct, 0) / n)
  const sitesBelowBar = participating.filter((r) => r.pct < bar).length
  return { participating: n, avgPct, sitesBelowBar }
}

/** Reader: the 7-day figure for the whole scope from ONE batched read (see getDetachmentsSoundoffCompliance7d),
 *  not one call per store. */
export async function getSoundoffComplianceForDetachments(detIds: string[]): Promise<ComplianceRollup> {
  if (detIds.length === 0) return { participating: 0, avgPct: null, sitesBelowBar: 0 }
  const pctById = await getDetachmentsSoundoffCompliance7d(detIds)
  return summarizeCompliance(detIds.map((id) => ({ detachmentId: id, pct: pctById[id] ?? null })))
}
