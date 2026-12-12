// lib/manhour/crosscheck-trend.ts — pure logic for the Crosscheck trend surface. No DB I/O.
import { COUPLED_VIOLATION_TYPES, BLIND_VIOLATION_TYPES } from '@/lib/biometrics/reconcile-dar'
import { escapeCsvCell } from '@/lib/csv'

export type Family = 'all' | 'coupled' | 'blind'
export type GroupBy = 'detachment' | 'supervisor' | 'violation_type' | 'status'
export type Metric = 'count' | 'rate'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const STATUS_LABELS: Record<string, string> = {
  pending: 'Pending',
  acknowledged: 'Acknowledged',
  exempt: 'Exempt',
  escalated: 'Escalated',
  resolved: 'Resolved',
  auto_resolved: 'Auto-resolved',
}

/** 'YYYY-MM-DD' (or Date) → 'YYYY-MM-H1' | 'YYYY-MM-H2'. */
export function halfMonthKey(d: string | Date): string {
  const iso = typeof d === 'string' ? d : d.toISOString().slice(0, 10)
  const [y, m, dayStr] = iso.split('-')
  const half = Number(dayStr) <= 15 ? 'H1' : 'H2'
  return `${y}-${m}-${half}`
}

/** Bucket key → ISO date of its first day ('YYYY-MM-01' or '-16'). */
export function halfMonthStart(key: string): string {
  const [y, m, half] = key.split('-')
  return `${y}-${m}-${half === 'H1' ? '01' : '16'}`
}

/** 'YYYY-MM-H1' | 'YYYY-MM-H2' → bucket end date ('YYYY-MM-15' or end of month). */
export function halfMonthEnd(key: string): string {
  const [y, m, half] = key.split('-')
  if (half === 'H1') return `${y}-${m}-15`
  // Date.UTC months are 0-based; passing the 1-based month with day 0 yields
  // the last day of month m.
  const lastDay = new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate()
  return `${y}-${m}-${String(lastDay).padStart(2, '0')}`
}

/** Bucket key → 'Feb 2026 · 1–15' | 'Feb 2026 · 16–EOM'. */
export function halfMonthLabel(key: string): string {
  const [y, m, half] = key.split('-')
  return `${MONTHS[Number(m) - 1]} ${y} · ${half === 'H1' ? '1–15' : '16–EOM'}`
}

/** Inclusive contiguous list of bucket keys from `fromKey` to `toKey`. */
export function enumerateHalfMonths(fromKey: string, toKey: string): string[] {
  const step = (key: string): string => {
    const [y, m, half] = key.split('-')
    if (half === 'H1') return `${y}-${m}-H2`
    const ny = Number(m) === 12 ? Number(y) + 1 : Number(y)
    const nm = Number(m) === 12 ? 1 : Number(m) + 1
    return `${ny}-${String(nm).padStart(2, '0')}-H1`
  }
  const out: string[] = []
  let cur = fromKey
  // guard against accidental infinite loops (max ~10yr of half-months)
  for (let i = 0; i < 240; i++) {
    out.push(cur)
    if (cur === toKey) break
    cur = step(cur)
  }
  return out
}

/** Family → the violation_type[] to pass to the RPC; null = all. */
export function familyTypes(family: Family): string[] | null {
  if (family === 'coupled') return [...COUPLED_VIOLATION_TYPES]
  if (family === 'blind') return [...BLIND_VIOLATION_TYPES]
  return null
}

// ---------------------------------------------------------------------------
// Task 3: series shaping (numerator ⋈ denominator → rate)
// ---------------------------------------------------------------------------

export type TrendNumeratorRow = {
  bucket_key: string
  bucket_start: string
  group_key: string
  violation_count: number
}
export type ObservedShiftsRow = {
  bucket_key: string
  group_key: string | null
  observed_guard_shifts: number
}
export type SeriesPoint = {
  bucketKey: string
  count: number
  observedShifts: number | null
  rate: number | null
}
export type Series = { groupKey: string; label: string; points: SeriesPoint[] }

export function shapeSeries(input: {
  numerator: TrendNumeratorRow[]
  observed: ObservedShiftsRow[]
  buckets: string[]
  labelFor: (groupKey: string) => string
}): Series[] {
  const { numerator, observed, buckets, labelFor } = input

  // Denominator: broadcast (bucket-total) when any observed row has a null group_key.
  const broadcast = observed.some((o) => o.group_key === null)
  const obsByBucket = new Map<string, number>()
  const obsByBucketGroup = new Map<string, number>()
  for (const o of observed) {
    if (o.group_key === null) obsByBucket.set(o.bucket_key, o.observed_guard_shifts)
    else obsByBucketGroup.set(`${o.bucket_key}|${o.group_key}`, o.observed_guard_shifts)
  }

  // Numerator: index by group then bucket; preserve first-seen group order.
  const order: string[] = []
  const numByGroup = new Map<string, Map<string, number>>()
  for (const n of numerator) {
    if (!numByGroup.has(n.group_key)) {
      numByGroup.set(n.group_key, new Map())
      order.push(n.group_key)
    }
    numByGroup.get(n.group_key)!.set(n.bucket_key, n.violation_count)
  }

  return order.map((groupKey) => {
    const counts = numByGroup.get(groupKey)!
    const points: SeriesPoint[] = buckets.map((bucketKey) => {
      const count = counts.get(bucketKey) ?? 0
      const shifts = broadcast
        ? (obsByBucket.get(bucketKey) ?? null)
        : (obsByBucketGroup.get(`${bucketKey}|${groupKey}`) ?? null)
      const rate = shifts && shifts > 0 ? (count / shifts) * 100 : null
      return { bucketKey, count, observedShifts: shifts, rate }
    })
    return { groupKey, label: labelFor(groupKey), points }
  })
}

// ---------------------------------------------------------------------------
// Task 4: movers, default window, CSV
// ---------------------------------------------------------------------------

export type Mover = {
  groupKey: string
  label: string
  prev: number
  latest: number
  delta: number
  sparkline: Array<number | null>
}

const metricValue = (p: SeriesPoint, metric: Metric): number | null =>
  metric === 'count' ? p.count : p.rate

const hasData = (p: SeriesPoint) =>
  (p.observedShifts !== null && p.observedShifts > 0) || p.count > 0

/** Change between a group's last two DATA buckets for the chosen metric; null if <2 data buckets. */
export function seriesDelta(
  points: SeriesPoint[], metric: Metric,
): { prev: number; latest: number; delta: number } | null {
  const comparable = points.filter((p) => hasData(p) && metricValue(p, metric) !== null)
  if (comparable.length < 2) return null
  const latest = metricValue(comparable[comparable.length - 1], metric) as number
  const prev = metricValue(comparable[comparable.length - 2], metric) as number
  return { prev, latest, delta: latest - prev }
}

/**
 * Movers = the change between a group's last two buckets that actually have DATA
 * ("has data" = scans observed (observedShifts>0) or a violation exists; NOT a
 * zero-filled gap). Improving = delta < 0.
 */
export function computeMovers(series: Series[], metric: Metric, topN = 5): {
  improved: Mover[]; regressed: Mover[]
} {
  const movers: Mover[] = []
  for (const s of series) {
    const d = seriesDelta(s.points, metric)
    if (!d) continue
    movers.push({
      groupKey: s.groupKey, label: s.label, prev: d.prev, latest: d.latest, delta: d.delta,
      sparkline: s.points.map((p) => metricValue(p, metric)),
    })
  }
  const improved = movers.filter((m) => m.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, topN)
  const regressed = movers.filter((m) => m.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, topN)
  return { improved, regressed }
}

/** Top-N series by latest data value (the default chart view when nothing is picked). */
export function topSeries(series: Series[], metric: Metric, n: number): Series[] {
  const score = (s: Series): number => {
    const d = seriesDelta(s.points, metric)
    if (d) return d.latest
    const vals = s.points.map((p) => metricValue(p, metric)).filter((v): v is number => v !== null)
    return vals.length ? vals[vals.length - 1] : -1
  }
  return [...series].sort((a, b) => score(b) - score(a)).slice(0, n)
}

/**
 * One combined "All" series across the given series. Per bucket: count = sum of counts;
 * observedShifts = SUM of per-entity denominators (detachment/supervisor) OR the SHARED
 * bucket-total when `sharedDenominator` (violation_type/status, where every series already
 * carries the same broadcast denominator — summing it would multiply the denominator wrongly).
 */
export function combinedSeries(
  series: Series[], buckets: string[], sharedDenominator: boolean, label = 'All (combined)',
): Series {
  const points: SeriesPoint[] = buckets.map((bucketKey) => {
    let count = 0, summed = 0, shared: number | null = null, anyShifts = false
    for (const s of series) {
      const p = s.points.find((pt) => pt.bucketKey === bucketKey)
      if (!p) continue
      count += p.count
      if (p.observedShifts !== null) { anyShifts = true; summed += p.observedShifts; shared = p.observedShifts }
    }
    const shifts = !anyShifts ? null : sharedDenominator ? shared : summed
    const rate = shifts && shifts > 0 ? (count / shifts) * 100 : null
    return { bucketKey, count, observedShifts: shifts, rate }
  })
  return { groupKey: '__all__', label, points }
}

/** Trailing `count` buckets ending at `latestKey`. */
export function defaultWindow(latestKey: string, count = 12): { fromKey: string; toKey: string } {
  // walk backwards count-1 steps from latestKey so the window is exactly count buckets
  const approxStart = (() => {
    let [y, m, half] = latestKey.split('-') as [string, string, string]
    let yi = Number(y), mi = Number(m), hi = half === 'H1' ? 0 : 1
    for (let i = 1; i < count; i++) {
      if (hi === 1) { hi = 0 } else { hi = 1; mi -= 1; if (mi === 0) { mi = 12; yi -= 1 } }
    }
    return `${yi}-${String(mi).padStart(2, '0')}-${hi === 0 ? 'H1' : 'H2'}`
  })()
  return { fromKey: approxStart, toKey: latestKey }
}

/** Window keys + a concrete upper date → RPC date params. */
export function windowDates(fromKey: string, _toKey: string, toDate: string): { from: string; to: string } {
  return { from: halfMonthStart(fromKey), to: toDate }
}

export function seriesToCsv(series: Series[], buckets: string[]): string {
  const lines = [
    ['group', 'bucket', 'count', 'observed_guard_shifts', 'rate_per_100']
      .map(escapeCsvCell)
      .join(','),
  ]
  for (const s of series) {
    const byBucket = new Map(s.points.map((p) => [p.bucketKey, p]))
    for (const b of buckets) {
      const p = byBucket.get(b)
      if (!p) continue
      lines.push([
        escapeCsvCell(s.label),
        escapeCsvCell(b),
        escapeCsvCell(p.count),
        escapeCsvCell(p.observedShifts),
        escapeCsvCell(p.rate),
      ].join(','))
    }
  }
  return lines.join('\n') + '\n'
}
