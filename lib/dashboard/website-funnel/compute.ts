// lib/dashboard/website-funnel/compute.ts
// PURE funnel analytics. No IO. nowMs is injected so week-bucketing stays deterministic.
import { deriveSource } from '@/lib/website-leads/types'
import {
  FunnelKind, FunnelRow, FunnelSummary, StageStat, ThroughputBucket, SourceStat, OutcomeRef,
  stagesFor, terminalNegativeFor, STAGE_LABELS,
} from './types'

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS
const PHT_OFFSET_MS = 8 * 3600 * 1000

export function median(nums: number[]): number | null {
  if (nums.length === 0) return null
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Monday 00:00 PHT of the week containing `ms`, returned as a real UTC epoch ms. */
export function phtWeekStartMs(ms: number): number {
  const d = new Date(ms + PHT_OFFSET_MS)
  const daysSinceMon = (d.getUTCDay() + 6) % 7 // 0=Sun..6=Sat → Mon-based
  const dayStartPht = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - daysSinceMon * DAY_MS
  return dayStartPht - PHT_OFFSET_MS
}

type HistEntry = { from: string; to: string; at: number }

function historyOf(row: FunnelRow): HistEntry[] {
  const raw = Array.isArray(row.meta?.status_history) ? row.meta.status_history : []
  return raw
    .map((e: any) => ({ from: String(e?.from ?? ''), to: String(e?.to ?? ''), at: Date.parse(e?.at) }))
    .filter((e: HistEntry) => Number.isFinite(e.at))
    .sort((a: HistEntry, b: HistEntry) => a.at - b.at)
}

/** Refinement #1: furthest positive stage from current status OR any history from/to. */
function maxPositiveRank(kind: FunnelKind, row: FunnelRow, hist: HistEntry[]): number {
  const stages = stagesFor(kind)
  const rankOf = (s: string) => stages.indexOf(s)
  let max = 0 // every lead reached 'new'
  const consider = (s: string) => { const r = rankOf(s); if (r > max) max = r }
  consider(row.status)
  for (const e of hist) { consider(e.from); consider(e.to) }
  return max
}

export function computeFunnelSummary(
  rowsIn: FunnelRow[],
  opts: { kind: FunnelKind; windowDays: number | null; nowMs: number },
): FunnelSummary {
  const { kind, windowDays, nowMs } = opts
  const stages = stagesFor(kind)
  const terminalPos = stages[stages.length - 1]
  const terminalNeg = terminalNegativeFor(kind)
  const rows = windowDays == null ? rowsIn : rowsIn.filter((r) => r.createdAtMs >= nowMs - windowDays * DAY_MS)
  const total = rows.length

  const enriched = rows.map((r) => {
    const hist = historyOf(r)
    return { r, hist, reach: maxPositiveRank(kind, r, hist) }
  })

  const reachAt = (rank: number) => enriched.filter((e) => e.reach >= rank).length

  function dwellsForStage(rank: number): number[] {
    const stageName = stages[rank]
    const out: number[] = []
    for (const { r, hist } of enriched) {
      const enteredAt = rank === 0 ? r.createdAtMs : (hist.find((e) => e.to === stageName)?.at ?? null)
      if (enteredAt == null) continue
      const exit = hist.find((e) => e.from === stageName && e.at >= enteredAt)
      if (!exit) continue
      const dwell = exit.at - enteredAt
      if (dwell >= 0) out.push(dwell)
    }
    return out
  }

  const stageStats: StageStat[] = stages.map((stage, rank) => {
    const reach = reachAt(rank)
    const isTerminal = rank === stages.length - 1
    const conversionPct = isTerminal || reach === 0 ? null : reachAt(rank + 1) / reach
    const dwells = isTerminal ? [] : dwellsForStage(rank)
    const med = median(dwells)
    return {
      stage,
      label: STAGE_LABELS[stage] ?? stage,
      reach,
      openNow: rows.filter((r) => r.status === stage).length,
      conversionPct,
      medianDwellDays: med == null ? null : med / DAY_MS,
      dwellSampleSize: dwells.length,
    }
  })

  const wonTotal = rows.filter((r) => r.status === terminalPos).length
  const lostTotal = rows.filter((r) => r.status === terminalNeg).length
  const decidedTotal = wonTotal + lostTotal
  const openTotal = rows.filter((r) => r.status !== terminalPos && r.status !== terminalNeg).length

  // weekly throughput
  const buckets = new Map<number, { created: number; won: number }>()
  const bump = (ms: number, key: 'created' | 'won') => {
    const w = phtWeekStartMs(ms)
    const b = buckets.get(w) ?? { created: 0, won: 0 }
    b[key]++
    buckets.set(w, b)
  }
  for (const { r, hist } of enriched) {
    bump(r.createdAtMs, 'created')
    if (r.status === terminalPos) bump(hist.find((e) => e.to === terminalPos)?.at ?? r.createdAtMs, 'won')
  }
  const throughput: ThroughputBucket[] = fillWeeks(buckets)

  // sources
  const srcMap = new Map<string, { total: number; won: number }>()
  for (const r of rows) {
    const src = deriveSource(r.meta) || 'Direct'
    const s = srcMap.get(src) ?? { total: 0, won: 0 }
    s.total++
    if (r.status === terminalPos) s.won++
    srcMap.set(src, s)
  }
  const sources: SourceStat[] = [...srcMap.entries()]
    .map(([source, s]) => ({ source, total: s.total, won: s.won, conversionPct: s.total ? s.won / s.total : null }))
    .sort((a, b) => b.total - a.total)

  const unassignedOpen = rows.filter(
    (r) => r.status !== terminalPos && r.status !== terminalNeg && r.assignedTo == null,
  ).length

  // close-the-loop
  const loopIdOf = (r: FunnelRow): string | null =>
    kind === 'sales' ? (r.meta?.converted?.detachment_id ?? null) : (r.meta?.hired_employee_id ?? null)
  const wonRows = rows.filter((r) => r.status === terminalPos)
  const closed = wonRows.filter((r) => loopIdOf(r))
  const loopRefs: OutcomeRef[] = closed.map((r) => ({ leadId: r.id, leadName: r.name, targetId: String(loopIdOf(r)), targetName: null }))

  const todayPht = new Date(nowMs + PHT_OFFSET_MS).toISOString().slice(0, 10)
  const proposalsSentCount = kind === 'sales' ? rows.filter((r) => !!r.meta?.proposal_sent_at).length : 0
  const surveysScheduledCount = kind === 'sales'
    ? rows.filter((r) => typeof r.meta?.survey?.date === 'string' && r.meta.survey.date >= todayPht).length : 0
  const offersAcceptedCount = kind === 'recruitment' ? rows.filter((r) => !!r.meta?.offer_accepted).length : 0
  const withDocumentsCount = kind === 'recruitment'
    ? rows.filter((r) => Array.isArray(r.meta?.documents) && r.meta.documents.length > 0).length : 0

  return {
    kind, asOfMs: nowMs, windowDays, total, openTotal, wonTotal, lostTotal, decidedTotal,
    overallConversionPct: total ? wonTotal / total : null,
    winRatePct: decidedTotal ? wonTotal / decidedTotal : null,
    lossRatePct: decidedTotal ? lostTotal / decidedTotal : null,
    stages: stageStats, throughput, sources, unassignedOpen,
    loopClosedCount: closed.length, loopOpenCount: wonTotal - closed.length, loopRefs,
    proposalsSentCount, surveysScheduledCount, offersAcceptedCount, withDocumentsCount,
  }
}

function fillWeeks(buckets: Map<number, { created: number; won: number }>): ThroughputBucket[] {
  const keys = [...buckets.keys()].sort((a, b) => a - b)
  if (keys.length === 0) return []
  const out: ThroughputBucket[] = []
  for (let w = keys[0]; w <= keys[keys.length - 1]; w += WEEK_MS) {
    const b = buckets.get(w) ?? { created: 0, won: 0 }
    out.push({ weekStartIso: new Date(w).toISOString(), created: b.created, won: b.won })
  }
  return out
}
