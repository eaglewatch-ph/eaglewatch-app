// The three-state switch (spec D5/D7, §8) and the PHT-month bound helper
// (spec §17.4.2 — this does NOT exist in lib/datetime; it is intentionally
// separate from phtDayBoundsUtc, which is day- not month-scoped). Pure.
export type GrammarMode = 'off' | 'pilot' | 'on'
export const GRAMMAR_MODES: readonly GrammarMode[] = ['off', 'pilot', 'on']

export function parseModeStrict(v: unknown): GrammarMode | null {
  return v === 'off' || v === 'pilot' || v === 'on' ? v : null
}
export function parseMode(v: unknown): GrammarMode {
  return parseModeStrict(v) ?? 'off'
}
export function modeAllows(mode: GrammarMode, isSuperAdmin: boolean): boolean {
  return mode === 'on' || (mode === 'pilot' && isSuperAdmin)
}

/** PHT calendar month containing `todayPht` ("YYYY-MM-DD") as UTC [from, to).
 *  Builds `+08:00`-anchored instants the same way phtDayBoundsUtc does —
 *  npm run lint:day-bounds only flags naive `T00:00:00Z` literals, not this. */
export function phtMonthUtcBounds(todayPht: string): { fromUtc: string; toUtc: string } {
  const [y, m] = todayPht.split('-').map(Number)
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
  const from = `${todayPht.slice(0, 7)}-01`
  return {
    fromUtc: new Date(`${from}T00:00:00.000+08:00`).toISOString(),
    toUtc: new Date(`${next}-01T00:00:00.000+08:00`).toISOString(),
  }
}
