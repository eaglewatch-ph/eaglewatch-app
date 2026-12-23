// lib/charts/nice-ticks.ts
//
// Y-axis tick math for HealthLineChart. Recharts' tickFormatter receives only
// (value, index) — never the tick array — so a formatter cannot know the step
// and a naive `Math.round(v / 1000) + 'k'` prints "2k 2k" for 1,774–1,840.
// The chart therefore computes its own ticks here and closes the formatter
// over `step`. Pure — unit-tested in __tests__/nice-ticks.test.ts.

/**
 * Round a raw step up to 1 / 2 / 2.5 / 5 / 10 × 10^n. `integer` drops the 2.5
 * bucket (it yields 2.5, 7.5 … ticks at n=0, and 25 → 250 is just a worse 5×).
 */
function niceStep(raw: number, integer: boolean): number {
  const exp = Math.floor(Math.log10(raw))
  const base = 10 ** exp
  const f = raw / base
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : !integer && f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10
  return nf * base
}

/** Decimals needed so `x` prints exactly (capped at 3). */
function decimalsFor(x: number): number {
  for (let d = 0; d <= 3; d++) {
    const scaled = x * 10 ** d
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9) return d
  }
  return 3
}

export function niceYTicks(
  min: number,
  max: number,
  opts: { count?: number; integer?: boolean } = {},
): { ticks: number[]; step: number; domain: [number, number] } {
  const count = Math.max(2, opts.count ?? 5)
  let lo = Number.isFinite(min) ? min : 0
  let hi = Number.isFinite(max) ? max : 1
  if (lo > hi) [lo, hi] = [hi, lo]
  if (lo === hi) { lo -= 1; hi += 1 }
  let step = niceStep((hi - lo) / (count - 1), !!opts.integer)
  if (opts.integer && step < 1) step = 1
  const start = Math.floor(lo / step) * step
  const end = Math.ceil(hi / step) * step
  const d = decimalsFor(step)
  const ticks: number[] = []
  for (let i = 0; start + i * step <= end + step / 1e6; i++) {
    ticks.push(Number((start + i * step).toFixed(d)))
  }
  return { ticks, step, domain: [ticks[0], ticks[ticks.length - 1]] }
}

const grouped = (v: number, maxDecimals: number) =>
  v.toLocaleString('en-PH', { minimumFractionDigits: 0, maximumFractionDigits: maxDecimals })

/**
 * Label for one tick. step ≥ 1,000 → "k" with the fewest decimals that keep
 * adjacent ticks distinct; otherwise a full grouped number ("1,780", "33.5").
 */
export function formatAxisTick(v: number, step: number): string {
  if (v === 0) return '0'
  if (step >= 1000) return `${grouped(v / 1000, decimalsFor(step / 1000))}k`
  return grouped(v, decimalsFor(step))
}

/** Y-axis width (px) that fits the longest 12px label — 7px/char + 8px, 28…56. */
export function axisLabelWidth(labels: string[]): number {
  const longest = labels.reduce((n, l) => Math.max(n, l.length), 0)
  return Math.min(56, Math.max(28, longest * 7 + 8))
}
