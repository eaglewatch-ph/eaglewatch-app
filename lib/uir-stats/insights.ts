// lib/uir-stats/insights.ts
// The Notable Changes strip (spec §5). Six rules, max six lines, ordered by severity:
// blue > spike > streak > backlog > unassigned > compliance. The WHOLE strip is
// evaluated only when a previous window is present (cmp=1); the caller renders a
// one-line prompt to turn comparison on when this returns nothing. Pure.
import { fmtInt } from './format'
import type { UirStatsTargets } from './targets'
import type { GroupBy, UirStatsResult } from './types'
import { lastBucketsFrom, type Drill } from './view'

export type InsightKind = 'blue' | 'spike' | 'streak' | 'backlog' | 'unassigned' | 'compliance'

export type Insight = {
  id: string
  kind: InsightKind
  text: string
  /** Opens the detail panel already narrowed, when the rule points at something drillable. */
  drill?: { card: string; drill: Drill[] }
}

const ORDER: InsightKind[] = ['blue', 'spike', 'streak', 'backlog', 'unassigned', 'compliance']
const MAX = 6
/** A spike needs a base this large before a doubling means anything (spec §5). */
const SPIKE_MIN_BASE = 10
/** Compliance moves smaller than this are noise (spec §5). */
const COMPLIANCE_PTS = 3

function pct(num: number, den: number): number {
  return den ? (num / den) * 100 : 0
}

/**
 * The window the CURRENT result was computed over. Needed by the streak rule, which is
 * counted over the last three buckets of it and must drill to the same three — the rest
 * of the rules narrow by a value and inherit the page window unchanged.
 *
 * Passed rather than read off `cur.meta`: `meta` is not one of the keys the insights
 * tier asks uir_stats for (UIR_INSIGHT_KEYS), and uir_stats omits an unasked key entirely
 * rather than returning it null.
 */
export type InsightWindow = { from: string; to: string; by: GroupBy }

/** The number of buckets the SQL's `last3` CTE requires a streak to appear in. */
const STREAK_BUCKETS = 3

export function buildInsights(cur: UirStatsResult, prev: UirStatsResult | null, targets: UirStatsTargets, window: InsightWindow): Insight[] {
  if (!prev) return []
  const out: Insight[] = []

  // 1. blue — any Code Blue in the period.
  const blue = cur.series_risk.filter((r) => r.risk === 'blue').reduce((a, r) => a + r.n, 0)
  if (blue > 0) {
    out.push({
      id: 'blue', kind: 'blue',
      text: `${fmtInt(blue)} Code Blue ${blue === 1 ? 'report' : 'reports'} in this period.`,
      drill: { card: 'riskmix', drill: [{ key: 'risk', value: 'blue' }] },
    })
  }

  // 2. spike — a type or a site at least doubled, on a base of at least 10.
  const prevTypes = new Map(prev.type_totals.map((t) => [t.type ?? '', t.n]))
  for (const t of cur.type_totals) {
    const base = prevTypes.get(t.type ?? '') ?? 0
    if (base >= SPIKE_MIN_BASE && t.n >= base * 2) {
      out.push({
        id: `spike-type-${t.type ?? 'none'}`, kind: 'spike',
        text: `${t.type ?? 'No type'} is up from ${fmtInt(base)} to ${fmtInt(t.n)} — at least double the previous period.`,
        drill: t.type ? { card: 'types', drill: [{ key: 'type', value: t.type }] } : undefined,
      })
    }
  }
  const prevSites = new Map(prev.sites.map((s) => [s.detachment_id ?? '', s.n]))
  for (const s of cur.sites) {
    const base = prevSites.get(s.detachment_id ?? '') ?? 0
    if (base >= SPIKE_MIN_BASE && s.n >= base * 2) {
      out.push({
        id: `spike-site-${s.detachment_id ?? s.site}`, kind: 'spike',
        text: `${s.site} is up from ${fmtInt(base)} to ${fmtInt(s.n)} — at least double the previous period.`,
        drill: s.detachment_id ? { card: 'sites', drill: [{ key: 'det', value: s.detachment_id }] } : undefined,
      })
    }
  }

  // 3. streak — a repeat issue present in each of the last three periods (computed in SQL).
  //
  // `s.n` counts ONLY the last three buckets (the `last3` CTE, 20260911120000) — that is
  // what "has appeared in each of the last three periods" means. The drill therefore has
  // to be over those three buckets too: sending det + type alone opened the whole page
  // window, so the panel's row count exceeded the number in the sentence beside it, by
  // more the longer the window. `since` is that window's start, clamped upward by
  // viewParams exactly as the SQL drops a bucket that falls outside the range.
  const streakSince = lastBucketsFrom(window.to, window.by, STREAK_BUCKETS)
  for (const s of cur.streaks) {
    out.push({
      id: `streak-${s.detachment_id}-${s.type}`, kind: 'streak',
      text: `${s.type} at ${s.site} has appeared in each of the last three periods (${fmtInt(s.n)} reports).`,
      drill: { card: 'repeat', drill: [
        { key: 'det', value: s.detachment_id },
        { key: 'type', value: s.type },
        { key: 'since', value: streakSince },
      ] },
    })
  }

  // 4. backlog — an SA's pending above the pending target.
  for (const sa of cur.by_sa) {
    if (sa.pending > targets.pendingAlert) {
      out.push({
        id: `backlog-${sa.sa_id ?? 'none'}`, kind: 'backlog',
        text: `${sa.sa} has ${fmtInt(sa.pending)} pending, above the target of ${fmtInt(targets.pendingAlert)}.`,
        drill: sa.sa_id
          ? { card: 'by-sa', drill: [{ key: 'sa', value: sa.sa_id }, { key: 'status', value: 'pending' }] }
          : undefined,
      })
    }
  }

  // 5. unassigned — pending at sites with no SA on record.
  const dq = cur.data_quality
  if (dq.pending_without_sa > 0) {
    out.push({
      id: 'unassigned', kind: 'unassigned',
      text: `${fmtInt(dq.pending_without_sa)} pending at ${fmtInt(dq.sites_without_sa)} ${dq.sites_without_sa === 1 ? 'site' : 'sites'} with no Security Assistant on record.`,
      // `nosa` is the restriction the sentence is ABOUT (20260914120000). Without it this
      // drill sent status=pending alone and opened every pending UIR in the window —
      // measured on prod 2026-09-14: the line said 5, the panel opened 124.
      drill: { card: 'dq', drill: [{ key: 'status', value: 'pending' }, { key: 'nosa', value: '1' }] },
    })
  }

  // 6. compliance — the "two a day" share moved at least three points, either way.
  const curGe2 = pct(cur.guard_days.ge2, cur.guard_days.days)
  const prevGe2 = pct(prev.guard_days.ge2, prev.guard_days.days)
  const move = curGe2 - prevGe2
  if (Math.abs(move) >= COMPLIANCE_PTS) {
    out.push({
      id: 'compliance', kind: 'compliance',
      text: `Guards filing at least two a day ${move > 0 ? 'rose' : 'fell'} ${Math.abs(move).toFixed(1)} points, ${prevGe2.toFixed(1)} % → ${curGe2.toFixed(1)} %.`,
    })
  }

  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)).slice(0, MAX)
}
