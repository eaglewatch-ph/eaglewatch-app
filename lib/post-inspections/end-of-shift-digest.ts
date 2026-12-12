// lib/post-inspections/end-of-shift-digest.ts
// PURE. Turns a shift's compliance cells + new-findings count into a digest
// decision + message. Cursor helpers (read/write a per-(det,shift) effDate map)
// give the cron single-fire idempotency. No I/O.
import { cellPct } from './compliance'
import type { ComplianceCell } from './compliance'
import type { InspectionShift } from './types'

export type BelowTargetArea = { areaName: string; filed: number; required: number; pct: number }

/** Areas whose compliance % is under target_pct (required > 0). Worst % first. */
export function computeBelowTargetAreas(cells: ComplianceCell[], targetPct: number): BelowTargetArea[] {
  const out: BelowTargetArea[] = []
  for (const c of cells) {
    if (c.required <= 0) continue
    const pct = cellPct(c.filed, c.required)
    if (pct == null || pct >= targetPct) continue
    out.push({ areaName: c.area_name, filed: c.filed, required: c.required, pct })
  }
  return out.sort((a, b) => a.pct - b.pct || a.areaName.localeCompare(b.areaName))
}

export type DigestDecision = { fire: boolean }
export function decideShiftDigest(belowTargetCount: number, newFindingsCount: number): DigestDecision {
  return { fire: belowTargetCount > 0 || newFindingsCount > 0 }
}

/** Plain-text digest (HTML-escaped downstream by the email body renderer). */
export function buildShiftDigestMessage(
  detachmentName: string, shift: InspectionShift, effDate: string,
  below: BelowTargetArea[], newFindingsCount: number,
): { title: string; body: string } {
  const shown = below.slice(0, 5)
  const more = below.length - shown.length
  const list = shown.map((b) => `${b.areaName} (${b.filed}/${b.required})`).join(', ')
    + (more > 0 ? `, +${more} more` : '')
  const areaClause = below.length > 0
    ? `${below.length} area${below.length === 1 ? '' : 's'} below target: ${list}.`
    : 'All areas met target.'
  const findClause = `${newFindingsCount} new finding${newFindingsCount === 1 ? '' : 's'}.`
  return {
    title: `Post inspections — ${detachmentName} ${shift} ${effDate}`,
    body: `${areaClause} ${findClause} Open the Post Inspections report for details.`,
  }
}

export type DigestCursor = Record<string, string>  // "<detId>:<shift>" -> effDate
export function readDigestCursor(raw: string): DigestCursor {
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? (v as DigestCursor) : {}
  } catch { return {} }
}
export function writeDigestCursor(cursor: DigestCursor, detId: string, shift: InspectionShift, effDate: string): DigestCursor {
  return { ...cursor, [`${detId}:${shift}`]: effDate }
}
