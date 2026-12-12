// lib/training/recert-analytics.ts
// PURE, edge-safe recert ANALYTICS aggregation over the rows loadRefresherDueRows
// already returns. NO `server-only`, no node/next imports — shared by the page
// reader (lib/training/recert-admin.ts), the dashboard health card, and tests.
// Mirrors lib/training/recert-summary.ts: a minimal structural input interface that
// RefresherDueRow satisfies, so this stays free of the server-only row import.
//
// Central definitions (see the design spec §3.2):
//  - Guard worst-state bucketing: each guard is placed in exactly ONE bucket by
//    their WORST recurring state (overdue > due_soon > up_to_date). 'none' rows
//    (non-recurring) are excluded. So compliant + dueSoon + overdue = totalGuards.
//    This DIFFERS from summarizeRecertDue (whose overdue/due-soon sets overlap —
//    correct for the EF stat, wrong for a composition/rate).
//  - Compliance rate = compliant / totalGuards × 100 (one decimal). A "compliant"
//    guard has NO overdue and NO due-soon recurring module.
//  - Cohorts group rows by key, bucket that cohort's guards by their worst state
//    WITHIN the cohort's rows (a guard at two detachments counts in each).
//  - Aging buckets each overdue GUARD by their OLDEST overdue dueAt → days past due.
//  - Cadence-source split counts overdue CERT-ROWS by cadenceSource.
import type { RecertState } from '@/types/training'
import type { CadenceSource } from '@/lib/training/cadence'

export type CohortDimension = 'client' | 'detachment' | 'curriculum' | 'module' | 'position'

/** Minimal shape the engine needs. RefresherDueRow structurally satisfies it. */
export interface RecertAnalyticsRow {
  employeeId: string
  position: string | null
  detachmentId: string | null
  detachmentName: string | null
  clientId: string | null
  clientName: string | null
  curriculumId: string
  curriculumName: string | null
  moduleId: string
  moduleTitle: string
  recertState: RecertState // 'overdue' | 'due_soon' | 'up_to_date' | 'none'
  dueAt: string // ISO; resolver-computed
  cadenceSource: CadenceSource // 'module' | 'client' | 'detachment'
}

export interface CohortStat {
  key: string
  label: string
  totalGuards: number
  compliant: number
  dueSoon: number
  overdue: number
  rate: number // compliant / totalGuards × 100, one decimal; 0 when no guards
}

export interface AgingBuckets {
  d0_30: number
  d31_60: number
  d61_90: number
  d90_plus: number
}

export interface CadenceSourceSplit {
  module: number
  client: number
  detachment: number
}

export interface RecertAnalytics {
  kpis: {
    totalGuards: number
    compliant: number
    dueSoon: number
    overdue: number
    rate: number
    modulesTracked: number
  }
  byPosition: CohortStat[]
  byClient: CohortStat[]
  byDetachment: CohortStat[]
  byCurriculum: CohortStat[]
  byModule: CohortStat[]
  aging: AgingBuckets
  cadenceSourceSplit: CadenceSourceSplit
}

const DAY_MS = 24 * 60 * 60 * 1000

// Worst-state ranking among the three RECURRING states ('none' excluded before use).
const WORST_RANK: Record<'overdue' | 'due_soon' | 'up_to_date', number> = {
  up_to_date: 0,
  due_soon: 1,
  overdue: 2,
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

/** The ONE rate definition: percent of guards fully compliant, one decimal, 0 for an empty cohort. */
export function recertRate(compliant: number, totalGuards: number): number {
  return totalGuards === 0 ? 0 : round1((compliant / totalGuards) * 100)
}

/** Bucket a set of rows (already a cohort, or the whole workforce) by each guard's
 *  WORST recurring state. Assumes 'none' rows already filtered out. */
function tallyGuards(rows: RecertAnalyticsRow[]): {
  totalGuards: number
  compliant: number
  dueSoon: number
  overdue: number
  rate: number
} {
  const worstByGuard = new Map<string, number>() // employeeId → WORST_RANK
  for (const r of rows) {
    const rank = WORST_RANK[r.recertState as 'overdue' | 'due_soon' | 'up_to_date']
    if (rank === undefined) continue // 'none' rows must be filtered before calling; skip defensively
    const prev = worstByGuard.get(r.employeeId)
    if (prev === undefined || rank > prev) worstByGuard.set(r.employeeId, rank)
  }
  let compliant = 0
  let dueSoon = 0
  let overdue = 0
  for (const rank of worstByGuard.values()) {
    if (rank === WORST_RANK.overdue) overdue++
    else if (rank === WORST_RANK.due_soon) dueSoon++
    else compliant++
  }
  const totalGuards = worstByGuard.size
  return { totalGuards, compliant, dueSoon, overdue, rate: recertRate(compliant, totalGuards) }
}

function buildCohort(
  rows: RecertAnalyticsRow[],
  keyOf: (r: RecertAnalyticsRow) => string | null,
  labelOf: (r: RecertAnalyticsRow) => string | null,
): CohortStat[] {
  const groups = new Map<string, { label: string; rows: RecertAnalyticsRow[] }>()
  for (const r of rows) {
    const key = keyOf(r)
    if (!key) continue
    const g = groups.get(key)
    if (g) g.rows.push(r)
    else groups.set(key, { label: labelOf(r) ?? '—', rows: [r] })
  }
  const stats: CohortStat[] = []
  for (const [key, { label, rows: gr }] of groups) {
    stats.push({ key, label, ...tallyGuards(gr) })
  }
  // Worst-first: lowest rate, then most overdue, then label for stable order.
  stats.sort((a, b) => a.rate - b.rate || b.overdue - a.overdue || a.label.localeCompare(b.label))
  return stats
}

/** The headline KPIs alone, from the minimal row shape. The JS definition: buildRecertAnalytics calls it (Analytics
 *  tab, snapshots) and recert-kpis-parity.test.ts pins it. The dashboard card (loadRecertKpis) does NOT call it: it
 *  reads the same figures from public.training_recert_kpis, so a change here must change that SQL function too. */
export function buildRecertKpis(
  rows: Pick<RecertAnalyticsRow, 'employeeId' | 'recertState'>[],
): RecertAnalytics['kpis'] {
  const recurring = rows.filter((r) => r.recertState !== 'none') as RecertAnalyticsRow[]
  return { ...tallyGuards(recurring), modulesTracked: recurring.length }
}

export function buildRecertAnalytics(rows: RecertAnalyticsRow[], now: number): RecertAnalytics {
  const recurring = rows.filter((r) => r.recertState !== 'none')

  const kpis = buildRecertKpis(recurring)

  const byPosition = buildCohort(recurring, (r) => r.position?.trim() || 'Unspecified', (r) => r.position?.trim() || 'Unspecified')
  const byClient = buildCohort(recurring, (r) => r.clientId, (r) => r.clientName)
  const byDetachment = buildCohort(recurring, (r) => r.detachmentId, (r) => r.detachmentName)
  const byCurriculum = buildCohort(recurring, (r) => r.curriculumId, (r) => r.curriculumName)
  const byModule = buildCohort(recurring, (r) => r.moduleId, (r) => r.moduleTitle)

  // Aging: each OVERDUE guard by their OLDEST overdue dueAt → days past due.
  const oldestOverdueByGuard = new Map<string, number>() // employeeId → oldest dueAt (ms)
  for (const r of recurring) {
    if (r.recertState !== 'overdue') continue
    const due = Date.parse(r.dueAt)
    if (Number.isNaN(due)) continue
    const prev = oldestOverdueByGuard.get(r.employeeId)
    if (prev === undefined || due < prev) oldestOverdueByGuard.set(r.employeeId, due)
  }
  const aging: AgingBuckets = { d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 }
  for (const due of oldestOverdueByGuard.values()) {
    const days = Math.floor((now - due) / DAY_MS)
    if (days <= 30) aging.d0_30++
    else if (days <= 60) aging.d31_60++
    else if (days <= 90) aging.d61_90++
    else aging.d90_plus++
  }

  // Cadence-source split over OVERDUE cert-rows (the Phase-8 override tie-in).
  const cadenceSourceSplit: CadenceSourceSplit = { module: 0, client: 0, detachment: 0 }
  for (const r of recurring) {
    if (r.recertState !== 'overdue') continue
    cadenceSourceSplit[r.cadenceSource]++
  }

  return { kpis, byPosition, byClient, byDetachment, byCurriculum, byModule, aging, cadenceSourceSplit }
}
