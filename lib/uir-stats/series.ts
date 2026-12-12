import type { GroupBy, RiskKey } from './types'
import { OTHER_TYPE_KEY } from './types'

export function pivotSeries<K extends string>(
  rows: ({ bucket: string; n: number } & Record<string, unknown>)[], keyField: string, keys: readonly K[],
): ({ bucket: string } & Record<K, number>)[] {
  const map = new Map<string, Record<string, number>>()
  for (const r of rows) {
    const rec = map.get(r.bucket) ?? Object.fromEntries(keys.map((k) => [k, 0]))
    const k = String(r[keyField])
    if ((keys as readonly string[]).includes(k)) rec[k] = (rec[k] ?? 0) + r.n
    map.set(r.bucket, rec)
  }
  return Array.from(map, ([bucket, rec]) => ({ bucket, ...rec } as { bucket: string } & Record<K, number>))
    .sort((a, b) => a.bucket.localeCompare(b.bucket))
}

// Date-only render anchored to noon UTC (same calendar day in every zone —
// the lint:tz-sanctioned pattern) and built directly off the UTC fields, not
// toLocaleDateString: no en-* locale renders both shapes this feature wants —
// en-PH is month-first ('May 1, 2026', not '1 May'), and every day-first
// locale (en-GB/en-AU/en-IN/...) abbreviates September as 'Sept', not 'Sep'.
// Same approach as lib/uir-stats/summary.ts's shortDate and
// components/uir-stats/FilterChips.tsx's d().
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function bucketLabel(bucket: string, by: GroupBy): string {
  const d = new Date(`${bucket}T12:00:00Z`)
  const day = d.getUTCDate()
  const month = SHORT_MONTHS[d.getUTCMonth()]
  const year = d.getUTCFullYear()
  return by === 'month' ? `${month} ${year}` : `${day} ${month}`
}

export function allBuckets(rows: { bucket: string }[]): string[] {
  return Array.from(new Set(rows.map((r) => r.bucket))).sort()
}

export type MatrixRow = { type: string; risk: RiskKey; cells: number[]; total: number }
export function typeMatrix(series: { bucket: string; type: string; risk: RiskKey; n: number }[], buckets: string[]) {
  const byType = new Map<string, { risk: RiskKey; cells: number[] }>()
  for (const r of series) {
    const rec = byType.get(r.type) ?? { risk: r.risk, cells: buckets.map(() => 0) }
    const i = buckets.indexOf(r.bucket)
    if (i >= 0) rec.cells[i] += r.n
    byType.set(r.type, rec)
  }
  const rows: MatrixRow[] = Array.from(byType, ([type, v]) => ({
    type: type === OTHER_TYPE_KEY ? 'Other' : type, risk: v.risk, cells: v.cells, total: v.cells.reduce((a, b) => a + b, 0),
  }))
  rows.sort((a, b) => (a.type === 'Other' ? 1 : b.type === 'Other' ? -1 : b.total - a.total))
  const max = Math.max(0, ...rows.filter((r) => r.type !== 'Other').flatMap((r) => r.cells))
  const columnTotals = buckets.map((_, i) => rows.reduce((a, r) => a + r.cells[i], 0))
  return { rows, max, columnTotals }
}
