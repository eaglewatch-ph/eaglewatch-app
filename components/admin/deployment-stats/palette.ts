// components/admin/deployment-stats/palette.ts
// Shared chart palette for the Deployment Statistics kit. Full `hsl(var(--chart-N))`
// strings — a bare `var(--chart-N)` renders BLACK (see HealthBarChart.impl.tsx).
import { NOT_SPLIT_KEY } from '@/lib/deployment-stats/chart-data'

export const PALETTE = [
  'hsl(var(--chart-1))',
  'hsl(var(--chart-2))',
  'hsl(var(--chart-3))',
  'hsl(var(--chart-4))',
  'hsl(var(--chart-5))',
]

/** The "Not split" remainder segment: neutral grey, never a palette colour. */
export const NOT_SPLIT_COLOR = 'hsl(var(--muted-foreground))'

/** One colour per series key, in order. The "Not split" key is grey and does NOT
 *  take a palette slot, so the other series keep the colours they have without it. */
export function seriesColors(keys: string[]): string[] {
  let next = 0
  return keys.map((k) => (k === NOT_SPLIT_KEY ? NOT_SPLIT_COLOR : PALETTE[next++ % PALETTE.length]))
}

/** Nine distinct series colours for a chart PAIR (Demand: Metro Manila's five series beside Province's four),
 *  so no colour means two different series in neighbouring panels (U14). Fixed mid-tones, spread round the
 *  hue wheel and across lightness; none is the grey of "Not split". */
export const PAIR_PALETTE = [
  'hsl(12 76% 55%)', // vermilion
  'hsl(40 90% 48%)', // gold
  'hsl(95 45% 38%)', // olive
  'hsl(168 65% 32%)', // deep teal
  'hsl(200 80% 45%)', // sky
  'hsl(250 55% 60%)', // violet
  'hsl(290 50% 38%)', // plum
  'hsl(335 70% 55%)', // pink
  'hsl(22 45% 33%)', // brown
]

/** One colour list per panel of a pair, taken in order from PAIR_PALETTE: `pairColors([5, 4])` gives five
 *  colours for the first panel and the next four for the second — never the same colour twice. Compute it for
 *  BOTH panels even when only one is shown, so a series keeps its colour when the other is filtered away. */
export function pairColors(counts: number[]): string[][] {
  let next = 0
  return counts.map((n) => Array.from({ length: n }, () => PAIR_PALETTE[next++ % PAIR_PALETTE.length]))
}
