// lib/sa-payroll/corrections/sa-preview.ts
// CLIENT-SAFE (no server imports). What the Security Assistant sees BEFORE sending a correction request: the periods the fix touches and how
// the incomplete-duty count and worked hours would move. The reviewer's preview (preview.ts) carries more (fingerprint, target snapshot,
// timestamps); this projection is the ONLY thing that crosses to the SA (hard rule h23: project on the server, field by field).

export const PREVIEW_REASON = 'preview'   // the rules refuse a blank reason; a preview never stores or shows it
export const SA_PREVIEW_DEBOUNCE_MS = 500
export const SA_PREVIEW_FAILED = 'Preview failed — check your connection and try again.'

export type SaEffectCell = {
  periodStart: string; periodEnd: string; periodCode: string | null
  openBefore: number; openAfter: number
  workedMinsBefore: number; workedMinsAfter: number
}
export type SaPreviewResult = { ok: true; cells: SaEffectCell[] } | { error: string }

export function toSaEffectCells(cells: readonly SaEffectCell[]): SaEffectCell[] {
  return cells.map((c) => ({
    periodStart: c.periodStart, periodEnd: c.periodEnd, periodCode: c.periodCode,
    openBefore: c.openBefore, openAfter: c.openAfter,
    workedMinsBefore: c.workedMinsBefore, workedMinsAfter: c.workedMinsAfter,
  }))
}

/** "0926: incomplete duties 2 → 0, hours +11.5 h". The sign is chosen AFTER rounding, so a tiny negative reads "unchanged", never "−0.0 h". */
export function saEffectLine(c: SaEffectCell): string {
  const label = c.periodCode ?? `${c.periodStart} to ${c.periodEnd}`
  const mins = c.workedMinsAfter - c.workedMinsBefore
  const h = Math.round(Math.abs(mins) / 6) / 10
  const hours = h === 0 ? 'hours unchanged' : `hours ${mins > 0 ? '+' : '−'}${h.toFixed(1)} h`
  return `${label}: incomplete duties ${c.openBefore} → ${c.openAfter}, ${hours}`
}
