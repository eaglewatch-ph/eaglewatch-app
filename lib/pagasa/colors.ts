// lib/pagasa/colors.ts
// Dependency-free TCWS palette + level type. Client-safe: importing this must NOT
// pull lib/pagasa/provinces.ts (which value-imports the 285 KB ph-provinces GeoJSON).
export type SignalLevel = 1 | 2 | 3 | 4 | 5

/** Monotonic severity ramp tuned for the dark showcase basemap.
 *  Tunable to PAGASA's official TCWS colors without touching consumers. */
export const TCWS_COLORS: Record<SignalLevel, string> = {
  1: '#fde047', // yellow
  2: '#fb923c', // orange
  3: '#f97316', // deep orange
  4: '#ef4444', // red
  5: '#b91c1c', // dark red
}

export function levelColor(level: number): string {
  return TCWS_COLORS[level as SignalLevel] ?? '#94a3b8'
}
