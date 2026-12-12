// lib/uir-stats/where-when.ts
// Pure shaping for the Where / When / Report-quality cards (spec §5, §7). No React, no Date locale.
import { addDaysPHT } from '@/lib/datetime/pht'
import { bucketLabel } from './series'
import type { SiteRow, UirStatsResult } from './types'

// ---------- Sites ----------
export type SiteMode = 'most' | 'per_gd' | 'weighted' | 'rejected'
export const SITE_MODES: SiteMode[] = ['most', 'per_gd', 'weighted', 'rejected']
export const SITE_MODE_LABEL: Record<SiteMode, string> = { most: 'Most UIRs', per_gd: 'Per guard-day', weighted: 'Risk-weighted', rejected: 'Most rejected' }

/** -1 (sinks to the bottom) when a normalised mode has no guard-days to divide by. */
export function siteScore(s: SiteRow, mode: SiteMode): number {
  if (mode === 'most') return s.n
  if (mode === 'rejected') return s.rejected
  if (!s.guard_days) return -1
  return mode === 'per_gd' ? s.n / s.guard_days : s.weighted / s.guard_days
}
export function rankSites(sites: SiteRow[], mode: SiteMode): SiteRow[] {
  return [...sites].sort((a, b) => siteScore(b, mode) - siteScore(a, mode) || b.n - a.n || a.site.localeCompare(b.site))
}
export function perGuardDay(n: number, gd: number): number | null { return gd ? n / gd : null }

// ---------- Area → city → site ----------
export type AreaCityRow = UirStatsResult['by_area_city'][number]
export type CityNode = { city: string; n: number; red_blue: number; rejected: number; sites: AreaCityRow[] }
export type AreaNode = { area: string; n: number; red_blue: number; rejected: number; cities: CityNode[] }
export const AREA_ORDER = ['NCR', 'Luzon', 'Visayas', 'Mindanao', 'Unknown']

export function nestAreaCity(rows: AreaCityRow[]): AreaNode[] {
  const areas = new Map<string, AreaNode>()
  for (const r of rows) {
    const a = areas.get(r.area) ?? { area: r.area, n: 0, red_blue: 0, rejected: 0, cities: [] }
    let c = a.cities.find((x) => x.city === r.city)
    if (!c) { c = { city: r.city, n: 0, red_blue: 0, rejected: 0, sites: [] }; a.cities.push(c) }
    c.sites.push(r); c.n += r.n; c.red_blue += r.red_blue; c.rejected += r.rejected
    a.n += r.n; a.red_blue += r.red_blue; a.rejected += r.rejected
    areas.set(r.area, a)
  }
  const out = Array.from(areas.values())
  for (const a of out) { a.cities.sort((x, y) => y.n - x.n || x.city.localeCompare(y.city)); for (const c of a.cities) c.sites.sort((x, y) => y.n - x.n || x.site.localeCompare(y.site)) }
  return out.sort((x, y) => y.n - x.n || AREA_ORDER.indexOf(x.area) - AREA_ORDER.indexOf(y.area))
}

/** recharts Treemap input: parents carry children (size is summed by recharts), leaves carry size. */
export type TreemapNode = { name: string; size: number; share: number; detachment_id?: string | null; children?: TreemapNode[] }
export function treemapData(nodes: AreaNode[]): TreemapNode[] {
  const share = (rb: number, n: number) => (n ? rb / n : 0)
  return nodes.filter((a) => a.n > 0).map((a) => ({
    name: a.area, size: a.n, share: share(a.red_blue, a.n),
    children: a.cities.map((c) => ({
      name: c.city, size: c.n, share: share(c.red_blue, c.n),
      children: c.sites.map((s) => ({ name: s.site, size: s.n, share: share(s.red_blue, s.n), detachment_id: s.detachment_id })),
    })),
  }))
}

// ---------- Quadrants ----------
export function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
export type QuadrantPoint = { detachment_id: string | null; site: string; x: number; y: number; r: number; n: number }
/** x = UIRs per guard-day, y = Red+Blue share (%), r = guards. Sites under minUirs or with no guard-days are left out. */
export function quadrantPoints(sites: SiteRow[], minUirs = 5): { points: QuadrantPoint[]; mx: number | null; my: number | null } {
  const points = sites
    .filter((s) => s.guard_days > 0 && s.n >= minUirs)
    .map((s) => ({ detachment_id: s.detachment_id, site: s.site, x: +(s.n / s.guard_days).toFixed(2), y: +((s.red_blue / s.n) * 100).toFixed(1), r: s.guards, n: s.n }))
  return { points, mx: median(points.map((p) => p.x)), my: median(points.map((p) => p.y)) }
}

// ---------- Calendar ----------
export const DOW_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
export const DOW_LONG = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

/** ISO weekday 1..7 of a YYYY-MM-DD, read off the UTC-noon anchor (no local-zone Date methods). */
export function isoDow(day: string): number {
  const d = new Date(`${day}T12:00:00Z`).getUTCDay()
  return d === 0 ? 7 : d
}
export type CalendarWeek = { start: string; days: (string | null)[] }
/** Weeks as columns, Mon..Sun as the 7 rows; edges padded with null. monthStarts marks where a month label goes. */
export function calendarLayout(from: string, to: string): { weeks: CalendarWeek[]; monthStarts: { label: string; week: number }[] } {
  const weeks: CalendarWeek[] = []
  const monthStarts: { label: string; week: number }[] = []
  let week: CalendarWeek = { start: from, days: Array<string | null>(7).fill(null) }
  for (let day = from; day <= to; day = addDaysPHT(day, 1)) {
    const dow = isoDow(day)
    if (dow === 1 && week.days.some(Boolean)) { weeks.push(week); week = { start: day, days: Array<string | null>(7).fill(null) } }
    week.days[dow - 1] = day
    if (day === from || day.endsWith('-01')) monthStarts.push({ label: bucketLabel(day, 'month').slice(0, 3), week: weeks.length })
  }
  weeks.push(week)
  return { weeks, monthStarts }
}

// ---------- Hour × day ----------
export type HeatCell = { dow: number; hour: number; n: number }
export function heatmapGrid(cells: HeatCell[]): { grid: number[][]; max: number; hourTotals: number[]; dowTotals: number[]; total: number } {
  const grid = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
  for (const c of cells) if (c.dow >= 1 && c.dow <= 7 && c.hour >= 0 && c.hour <= 23) grid[c.dow - 1][c.hour] += c.n
  const hourTotals = Array.from({ length: 24 }, (_, h) => grid.reduce((a, row) => a + row[h], 0))
  const dowTotals = grid.map((row) => row.reduce((a, b) => a + b, 0))
  return { grid, max: Math.max(0, ...grid.flat()), hourTotals, dowTotals, total: dowTotals.reduce((a, b) => a + b, 0) }
}
/**
 * Busiest contiguous window of `width` hours (wrapping midnight), from the 24 hourly
 * totals alone. `to` is exclusive, mod 24.
 *
 * Split out from `peakWindow` so the page can compute the `when` section's collapsed
 * headline from `result.headlines.hour_counts` — one aggregate on the pass that already
 * runs — instead of holding the whole `hour_dow` grid above the fold just to fold it
 * back down to these 24 numbers. It is a sliding window over 24 CIRCULAR starts, not a
 * fixed set of bands, which is why all 24 totals are needed and not a handful.
 */
export function peakWindowFromHourTotals(hourTotals: number[], width = 4): { from: number; to: number; share: number } | null {
  const total = hourTotals.reduce((a, b) => a + b, 0)
  if (!total) return null
  let best = -1, from = 0
  for (let h = 0; h < 24; h++) {
    let s = 0
    for (let i = 0; i < width; i++) s += hourTotals[(h + i) % 24]
    if (s > best) { best = s; from = h }
  }
  return { from, to: (from + width) % 24, share: best / total }
}
/** Busiest contiguous window of `width` hours (wrapping midnight). `to` is exclusive, mod 24. */
export function peakWindow(cells: HeatCell[], width = 4): { from: number; to: number; share: number } | null {
  return peakWindowFromHourTotals(heatmapGrid(cells).hourTotals, width)
}
export function hour12(h: number): string {
  const x = ((h % 24) + 24) % 24
  return `${x % 12 === 0 ? 12 : x % 12} ${x < 12 ? 'am' : 'pm'}`
}
/** "6–10 pm", "9 pm–1 am". `toExcl` is the exclusive end hour. */
export function hourWindow(from: number, toExcl: number): string {
  const a = ((from % 24) + 24) % 24, b = ((toExcl % 24) + 24) % 24
  const [sa, pa] = hour12(a).split(' '), [sb, pb] = hour12(b).split(' ')
  return pa === pb ? `${sa}–${sb} ${pb}` : `${sa} ${pa}–${sb} ${pb}`
}

// ---------- Pareto ----------
/** Number of types (from the top) needed to reach `threshold` of all UIRs. */
export function paretoCut(rows: UirStatsResult['pareto'], threshold = 0.8): number {
  const i = rows.findIndex((r) => r.cum_share >= threshold - 1e-9)
  return i < 0 ? rows.length : i + 1
}

// ---------- Compare table ----------
export type CompareKey = 'per_gd' | 'red_blue' | 'store_side' | 'repeat' | 'photo' | 'approval' | 'median_h'
export type CompareMetric = { key: CompareKey; label: string; better: 'high' | 'low' | 'none'; kind: 'ratio' | 'pct' | 'count' | 'hours' }
export const COMPARE_METRICS: CompareMetric[] = [
  { key: 'per_gd', label: 'UIRs per guard-day', better: 'high', kind: 'ratio' },
  { key: 'red_blue', label: 'Red + Blue share', better: 'low', kind: 'pct' },
  { key: 'store_side', label: 'Store-side findings', better: 'none', kind: 'pct' },
  { key: 'repeat', label: 'Repeat issues', better: 'low', kind: 'count' },
  { key: 'photo', label: 'Photo evidence rate', better: 'high', kind: 'pct' },
  { key: 'approval', label: 'Approval rate', better: 'high', kind: 'pct' },
  { key: 'median_h', label: 'Median decision time', better: 'low', kind: 'hours' },
]
export function compareValues(r: UirStatsResult): Record<CompareKey, number | null> {
  const k = r.kpis
  const known = r.controllable_by_type.reduce((a, t) => a + t.guard + t.store, 0)
  const store = r.controllable_by_type.reduce((a, t) => a + t.store, 0)
  return {
    per_gd: r.guard_days.days ? k.total / r.guard_days.days : null,
    red_blue: k.total ? k.red_blue / k.total : null,
    store_side: known ? store / known : null,
    repeat: r.repeat_issues.length,
    photo: k.total ? k.with_photo / k.total : null,
    approval: k.decided ? k.approved / k.decided : null,
    median_h: k.turnaround_p50_h,
  }
}
/** Indices of the best and worst non-null value; -1 when there is no strict winner. */
export function bestWorst(values: (number | null)[], better: 'high' | 'low' | 'none'): { best: number; worst: number } {
  if (better === 'none') return { best: -1, worst: -1 }
  const idx = values.map((v, i) => [v, i] as const).filter((x): x is readonly [number, number] => x[0] !== null)
  if (idx.length < 2) return { best: -1, worst: -1 }
  const sorted = [...idx].sort((a, b) => (better === 'high' ? b[0] - a[0] : a[0] - b[0]))
  if (sorted[0][0] === sorted[sorted.length - 1][0]) return { best: -1, worst: -1 }
  return { best: sorted[0][1], worst: sorted[sorted.length - 1][1] }
}
