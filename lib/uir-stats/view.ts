// lib/uir-stats/view.ts
// The "View all" panel's state: a card id plus a drill trail. Encoded in ?view=
// as `card|key=value|key=value` (spec §4, §7). Pure.
import { addDaysPHT } from '@/lib/datetime/pht'
import { drillBasis, flowIgnores, isStockSpec, seriesDrillBasis } from '@/lib/stats/basis'
import type { UirStatsParams } from './params'
import { uirCardBasis } from './basis'
import { bucketLabel } from './series'
import { UIR_STATUSES, type Basis, type GroupBy, type RiskKey, type UirStatus } from './types'
import { hourWindow, DOW_LONG } from './where-when'

export const DRILL_KEYS = ['type', 'det', 'bucket', 'day', 'since', 'bar', 'status', 'risk', 'area', 'city', 'client', 'region', 'pc', 'sa', 'guard', 'hour', 'dow', 'agency', 'ctrl', 'photos', 'gps', 'nosa'] as const
export type DrillKey = (typeof DRILL_KEYS)[number]
export type Drill<K extends string = DrillKey> = { key: K; value: string }
export type View<K extends string = DrillKey> = { card: string; drill: Drill<K>[] }

/** Card titles for the breadcrumb. Keys are the ChartCard ids. */
export const CARD_LABEL: Record<string, string> = {
  period: 'UIRs per period', types: 'Incident types', risk: 'Criticality', status: 'Status split',
  daily: 'Daily volume', pareto: 'Which types make up 80 %', riskmix: 'Risk mix', controllable: "Store's side vs guard's side",
  'where-area': 'By area and city', 'where-region': "McDonald's region and PC", sites: 'Sites', quadrants: 'Site quadrants',
  repeat: 'Repeat issues', compare: 'Compare sites', calendar: 'Calendar', 'hour-dow': 'Hour × day', dow: 'Day of week',
  quality: 'Report quality flags', evidence: 'Evidence by site',
  // PR3. `dq` is BOTH a SectionId and a card id; they are different namespaces
  // and this one is the card. Keys here must match the ChartCard `id` props.
  waterfall: 'Where the backlog went', 'pending-over-time': 'Pending over time',
  'backlog-age': 'Backlog by age', turnaround: 'Time to a decision',
  rejections: 'Why UIRs were rejected', targets: 'Against target',
  'by-sa': 'By Security Assistant', guards: 'Guards', dq: 'Gaps worth fixing',
}

export function parseView(raw: string | null): View<DrillKey> | null
export function parseView<K extends string>(raw: string | null, allowed: readonly K[]): View<K> | null
export function parseView<K extends string>(raw: string | null, allowed: readonly K[] = DRILL_KEYS as unknown as readonly K[]): View<K> | null {
  if (!raw) return null
  const [card, ...rest] = raw.split('|')
  if (!card) return null
  const drill: Drill<K>[] = []
  for (const seg of rest) {
    const i = seg.indexOf('=')
    if (i < 0) continue
    const key = seg.slice(0, i) as K
    if (!(allowed as readonly string[]).includes(key)) continue
    drill.push({ key, value: decodeURIComponent(seg.slice(i + 1)) })
  }
  return { card, drill }
}

export function serializeView<K extends string = DrillKey>(v: View<K> | null): string | null {
  if (!v) return null
  return [v.card, ...v.drill.map((d) => `${d.key}=${encodeURIComponent(d.value)}`)].join('|')
}

export function bucketRange(bucket: string, by: GroupBy): { from: string; to: string } {
  if (by === 'day') return { from: bucket, to: bucket }
  if (by === 'week') return { from: bucket, to: addDaysPHT(bucket, 6) }
  const [y, m] = bucket.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { from: `${bucket.slice(0, 7)}-01`, to: `${bucket.slice(0, 7)}-${String(last).padStart(2, '0')}` }
}

/**
 * The bucket a date falls IN — the inverse of `bucketRange`, and the TS mirror of the
 * RPC's `date_trunc(v_by, …)`. Postgres weeks start on MONDAY, and every date here is
 * read noon-anchored so the weekday is stable in any host zone (lib/datetime/pht.ts).
 */
export function bucketStart(date: string, by: GroupBy): string {
  if (by === 'day') return date
  if (by === 'month') return `${date.slice(0, 7)}-01`
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay() // 0 Sun .. 6 Sat
  return addDaysPHT(date, -((dow + 6) % 7))
}

/**
 * The first day of the Nth-most-recent bucket of a window ending at `to` — the TS mirror
 * of the `last3` CTE in 20260911120000:
 *
 *   date_trunc(v_by, v_to_d::timestamp - ('1 ' || v_by)::interval * g)   for g in 0..n-1
 *
 * so `lastBucketsFrom(to, by, 3)` is the g = 2 value: the start of the window a "present
 * in each of the last three periods" figure was counted over. The caller clamps it against
 * its own `from` — the SQL does the same, dropping a bucket that falls outside the range
 * (and emitting no streaks at all when fewer than three survive).
 */
export function lastBucketsFrom(to: string, by: GroupBy, n: number): string {
  if (by === 'day') return addDaysPHT(to, -(n - 1))
  if (by === 'week') return bucketStart(addDaysPHT(to, -7 * (n - 1)), 'week')
  const [y, m] = to.slice(0, 7).split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 - (n - 1), 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`
}

/**
 * The window a drill off `card` starts from, BEFORE any drill step narrows it — the UIR
 * twin of lib/ci-stats/view.ts:cardCohort. See lib/stats/basis.ts for the contract.
 *
 * A drill inherits the cohort of the card that was clicked. The reported instance here is
 * the waterfall: every figure on it comes from the RPC's forced submitted-basis unbounded
 * set (the `bl` CTE), so re-querying its rows on the page basis described a different
 * pile from the one drawn. Time-to-a-decision has the same shape on the decided basis.
 */
export function cardCohort(base: UirStatsParams, card: string, trail: readonly Drill[] = []): UirStatsParams {
  const spec = uirCardBasis(card)
  // A card DRAWN without the status chips must be DRILLED without them, or the panel
  // answers a narrower question than the bar that was clicked. This runs BEFORE the series
  // branch on purpose: that branch computes `kept` from the incoming status set, so
  // neutralising after it is too late. On this dashboard the status chips are the only
  // axis a card can declare it ignores (CI's equivalent is the stage filter), so the
  // presence of `ignores` IS the instruction. viewParams' loop still narrows to the
  // clicked bar afterwards, which is why Approved and Rejected are unaffected.
  const src: UirStatsParams = flowIgnores(spec) ? { ...base, status: [...UIR_STATUSES] } : base
  // A drill onto ONE series of a flow card is a narrower claim than the card, so it is
  // asked first — the waterfall's Approved/Rejected bars are decided-basis even though
  // the card as a whole is submitted-basis.
  const series = seriesDrillBasis(spec, trail)
  if (series && series !== 'stock') {
    // Same 'decided' rule as below: parseUirStatsParams drops pending on that basis, so
    // carrying it through would ask the RPC for rows it cannot return.
    const kept = series === 'decided' ? src.status.filter((s) => s !== 'pending') : [...src.status]
    return { ...src, basis: series as Basis, status: kept.length ? kept : [...UIR_STATUSES].filter((s) => series !== 'decided' || s !== 'pending') }
  }
  if (series === 'stock' || isStockSpec(spec)) {
    // What uir_stats' own backlog CTEs use: submitted basis, unbounded history up to the
    // window's end. Status is narrowed to `pending` rather than neutralised to all four:
    // every stock card here counts the pending pile (backlog_age's four buckets are all
    // `review_status = 'pending'`, migration 20260914100000 l.382+), so carrying all four
    // widened the panel to 9,863 rows under a card whose own population was 153.
    return { ...src, from: '2000-01-01', by: 'day', basis: 'submitted', status: ['pending'] }
  }
  const b = drillBasis(spec)
  if (!b) return src
  // parseUirStatsParams drops 'pending' whenever the basis is 'decided' (a pending report
  // has no decision date), so a drill that switches to it must drop it too or it asks for
  // rows the RPC cannot return.
  const status = b === 'decided' ? src.status.filter((s) => s !== 'pending') : src.status
  return { ...src, basis: b as Basis, status: status.length ? status : [...UIR_STATUSES].filter((s) => b !== 'decided' || s !== 'pending') }
}

export function viewParams(base: UirStatsParams, v: View): UirStatsParams {
  let p: UirStatsParams = { ...cardCohort(base, v.card, v.drill), tbl: [] }
  for (const d of v.drill) {
    switch (d.key) {
      case 'type': p = { ...p, type: [d.value] }; break
      case 'status': p = { ...p, status: [d.value as UirStatus] }; break
      case 'risk': p = { ...p, risk: [d.value as RiskKey] }; break
      // Clamp to the window the user actually chose. A week or month bucket at either
      // end of the range is PARTIAL: selecting 3-11 Sep by week puts the first bar in
      // the bucket beginning 31 Aug, and drilling it used to re-query 31 Aug - 6 Sep,
      // so the panel and its CSV showed three days that were never in the bar clicked.
      case 'bucket': {
        // `p.by`, NOT `base.by`. The period card's list is unguarded, so a bucket
        // drill can follow a bucket drill — and the second one lists the DAYS inside
        // the first (the panel re-renders at `p.by`, which this case has already set
        // to 'day'). Reading `base.by` there re-expanded a day back to its whole month
        // or week before the clamp, and the clamp cannot widen: under `by=month` the
        // second click was a complete NO-OP — the breadcrumb grew, the cohort never
        // narrowed — and under `by=week` it silently selected the seven days FOLLOWING
        // the one clicked.
        const r = bucketRange(d.value, p.by)
        // Clamp against `p`, not `base`: drills compose, and a later step must never
        // widen what an earlier one narrowed. For the first drill the two are equal.
        const from = r.from < p.from ? p.from : r.from
        const to = r.to > p.to ? p.to : r.to
        p = { ...p, from, to, by: 'day' }
        break
      }
      // A MARKER, not a filter: 'bar' exists only so seriesDrillHit can tell which bar of
      // a flow card was clicked, and it must narrow nothing itself. Without this explicit
      // arm the `default:` below would write `p.bar = 'filed'`, leaking a stray param into
      // the URL and into the RPC input.
      case 'bar': break
      case 'day': p = { ...p, from: d.value, to: d.value, by: 'day' }; break
      // A bare start date, for a figure counted over the tail of the window rather than
      // over a single bucket — the streak insight's "each of the last three periods".
      // Clamps upward only: a drill may never widen what the page or an earlier step
      // already narrowed, which is the same rule the `bucket` case above obeys.
      case 'since': p = { ...p, from: d.value > p.from ? d.value : p.from }; break
      case 'hour': p = { ...p, hour: Number(d.value) }; break
      case 'dow': p = { ...p, dow: Number(d.value) }; break
      case 'agency': case 'ctrl': case 'photos': case 'gps': case 'nosa': p = { ...p, [d.key]: d.value === '1' }; break
      default: p = { ...p, [d.key]: d.value }
    }
  }
  return p
}

/** What a flow card's bar markers are called in a breadcrumb. */
const BAR_LABEL: Record<string, string> = { filed: 'Filed in period' }

const FLAG_LABEL: Record<string, [string, string]> = {
  agency: ['Agency notified', 'Agency not notified'], ctrl: ['Guard controllable', "Store's side"],
  photos: ['With photos', 'No photos'], gps: ['GPS captured', 'No GPS'],
  nosa: ['No Security Assistant', 'Has a Security Assistant'],
}
function drillLabel(d: Drill, by: GroupBy): string {
  switch (d.key) {
    case 'bucket': return bucketLabel(d.value, by)
    case 'day': return bucketLabel(d.value, 'day')
    case 'hour': return hourWindow(Number(d.value), Number(d.value) + 1)
    case 'dow': return DOW_LONG[Number(d.value) - 1] ?? d.value
    case 'status': return d.value.replace('_', ' ')
    case 'since': return `from ${bucketLabel(d.value, 'day')}`
    // Without this the breadcrumb would read the bare marker value, "Filed".
    case 'bar': return BAR_LABEL[d.value] ?? d.value
    case 'agency': case 'ctrl': case 'photos': case 'gps': case 'nosa': return FLAG_LABEL[d.key][d.value === '1' ? 0 : 1]
    default: return d.value
  }
}

export type Crumb = { label: string; view: View | null }
export function breadcrumbs(v: View, ctx: { by: GroupBy; names?: Partial<Record<DrillKey, Record<string, string>>> }): Crumb[] {
  const out: Crumb[] = [{ label: 'All UIRs', view: null }, { label: CARD_LABEL[v.card] ?? v.card, view: { card: v.card, drill: [] } }]
  v.drill.forEach((d, i) => {
    const named = ctx.names?.[d.key]?.[d.value]
    const label = named ?? drillLabel(d, ctx.by)
    out.push({ label: label.charAt(0).toUpperCase() + label.slice(1), view: { card: v.card, drill: v.drill.slice(0, i + 1) } })
  })
  return out
}
