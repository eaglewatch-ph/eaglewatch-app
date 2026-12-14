// lib/dmc/shift-times-label.ts
//
// Client-safe text helpers for the McDonald's DTR store label and compliance section (no imports: the grid is a client component and
// must not pull the duty helpers in just to print a string). The values come from lib/dmc/store-duty-info.ts.

/** "7AM-7PM" per shift with a post; null for a shift without one. */
export type ShiftTimes = { ds: string | null; ns: string | null }

/** "DS 7AM-7PM · NS 7PM-7AM"; null when the store has no shift with a post. */
export function formatShiftTimes(t: ShiftTimes | null | undefined): string | null {
  if (!t) return null
  const parts: string[] = []
  if (t.ds) parts.push(`DS ${t.ds}`)
  if (t.ns) parts.push(`NS ${t.ns}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

/** Whole hours bare, otherwise one decimal ("12" / "10.5"). */
export function fmtHrsLabel(h: number): string {
  return Number.isInteger(h) ? String(h) : h.toFixed(1)
}
