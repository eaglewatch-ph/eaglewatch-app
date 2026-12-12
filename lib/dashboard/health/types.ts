// lib/dashboard/health/types.ts
// Shared data shapes for the Health & Trends dashboard section.
// All types are plain serializable data — no functions, no class instances.

import type { AdminClassification } from '@/lib/admin-rbac/sections'

/** Base for every health card data shape. A card with unavailable=true should
 *  render an "unavailable" fallback — never crash the grid. */
export type HealthCardBase = {
  unavailable?: boolean
  asOfMs: number
}

// ---------------------------------------------------------------------------
// Workforce Status Donut (§3.7)
// ---------------------------------------------------------------------------

export type DonutSegment = {
  /** Display label for the segment */
  label: string
  /** Employee count */
  count: number
  /** Chart color key from ChartConfig — always 'tier1' | 'tier2' | 'tier3' | 'tier4' */
  colorKey: string
}

export type WorkforceDonutData = HealthCardBase & {
  segments: DonutSegment[]
  /** Active workforce = Tier II + Tier III (everyone except terminal + in-process).
   *  Matches EMPLOYEE_ACTIVE_WORKFORCE_STATUSES — NOT Tier II alone. */
  activeTotal: number
}

// ---------------------------------------------------------------------------
// Tenure Tiers (§3.5)
// ---------------------------------------------------------------------------

export type TenureBand = '<6mo' | '6-24mo' | '2-5y' | '5y+' | 'unknown'

export type TenureBandCount = {
  band: TenureBand
  count: number
}

export type TenureTierData = HealthCardBase & {
  bands: TenureBandCount[]
  total: number
}

// ---------------------------------------------------------------------------
// Attrition Mix (§3.3)
// ---------------------------------------------------------------------------

export type AttritionExitReason = 'resigned' | 'dismissed' | 'backout' | 'awol_permanent' | 'deceased'

export type AttritionMonthBucket = {
  /** YYYY-MM */
  month: string
  /** Short display label, e.g. "Jan '26" */
  label: string
  resigned: number
  dismissed: number
  backout: number
  awol_permanent: number
  deceased: number
}

export type AttritionMixData = HealthCardBase & {
  months: AttritionMonthBucket[]
  totalLast6Mo: number
}

// ---------------------------------------------------------------------------
// Hiring Funnel (§3.4)
// ---------------------------------------------------------------------------

export type HiringStage = {
  /** Display label */
  label: string
  /** Current count */
  count: number
  /** Color key for the bar chart */
  colorKey: string
}

export type HiringFunnelData = HealthCardBase & {
  stages: HiringStage[]
  total: number
}

// ---------------------------------------------------------------------------
// Uniform Releases (§5)
// ---------------------------------------------------------------------------

export type UniformReleaseItem = {
  id: string
  employee_id: string
  item_name: string
  item_category: string | null
  quantity: number
  unit_value: number | null
  issued_at: string
  returned_at: string | null
  /** true when returned_at IS NULL and days since issued_at > UNIFORM_OVERDUE_DAYS */
  isOverdue: boolean
  /** href to employee profile uniform-releases tab */
  profileHref: string
}

export type UniformReleasesData = HealthCardBase & {
  /** Count of issues in the trailing 90 days */
  issuedLast90d: number
  /** Count of outstanding (returned_at IS NULL) */
  outstanding: number
  /** Sum of quantity × unit_value for outstanding items */
  outstandingValue: number
  /** Count of ALL outstanding items past UNIFORM_OVERDUE_DAYS (not just the 5 shown) */
  overdueTotal: number
  /** 5 most recent items (issued or returned) */
  recentItems: UniformReleaseItem[]
}

// ---------------------------------------------------------------------------
// Manhour Trend (§3.1) — SNAPSHOT (manhour_period_totals)
// ---------------------------------------------------------------------------

export type ManhourTrendPoint = {
  /** Half-month bucket key, e.g. '2026-06-H1' */
  key: string
  /** Short axis label, e.g. 'Jun 1–15' */
  label: string
  billed: number
  actual: number
  /** Signed authorised TEMPORARY hours (augmentation +, temporary reduction −)
   *  for this bucket — SEPARATE from billed, never folded into it (owner
   *  decision 2026-09-24). See computeTemporaryHours. */
  temporary: number
}

export type ManhourTrendData = HealthCardBase & {
  points: ManhourTrendPoint[]
  /** actual − (billed + temporary) for the latest (in-progress) bucket —
   *  judged against permanent + temporary authorization; null when no data. */
  currentDeltaHrs: number | null
  /** label of the latest bucket, e.g. 'Jun 1–15' */
  currentLabel: string | null
  /** Signed authorised temporary hours for the latest bucket (same value as
   *  the last point's `temporary`); null when no data. Surfaced separately so
   *  the card can label it "Augmentation (tenant-paid)" / "Temporary
   *  reduction" rather than silently folding it into currentDeltaHrs. */
  currentTemporaryHrs: number | null
}

// ---------------------------------------------------------------------------
// IDOF Coverage Trend (§3.2) — SNAPSHOT (kpi_daily_snapshots)
// ---------------------------------------------------------------------------

export type IdofCoveragePoint = {
  /** YYYY-MM-DD */
  day: string
  /** Short axis label, e.g. 'Jun 9' */
  label: string
  authorized: number | null
  /** null = no snapshot existed for that day (sparse history — honest gap) */
  deployed: number | null
}

export type IdofCoverageTrendData = HealthCardBase & {
  points: IdofCoveragePoint[]
  latestAuthorized: number | null
  latestDeployed: number | null
  /** 100 × deployed/authorized on the latest day where both exist */
  latestCoveragePct: number | null
}

// ---------------------------------------------------------------------------
// Compliance Scorecard (§3.6) — LIVE + kpi sparklines
// ---------------------------------------------------------------------------

export type ScorecardMetric = {
  key: 'dar' | 'soundoff'
  label: string
  /** 0–100, null = no data */
  pct: number | null
  /** trailing-7-day values (oldest first) for TrendSparkline */
  sparkline: Array<number | null>
  /** e.g. '12/30 detachments' */
  detail: string
  href: string
}

export type ComplianceScorecardData = HealthCardBase & {
  metrics: ScorecardMetric[]
  /** ias_records awaiting action (voided_at IS NULL AND action_taken IS NULL) */
  openIasCount: number
  /** biometric_violations status='pending' */
  pendingViolationsCount: number
  /** mean of available metric pcts (IAS excluded per spec §3.6) */
  combinedScore: number | null
}

// ---------------------------------------------------------------------------
// Recert Compliance Scorecard (§D / PR7a point-in-time + PR7b sparkline)
// ---------------------------------------------------------------------------

export type RecertComplianceData = HealthCardBase & {
  /** Overall workforce compliance rate %, null when no recurring certs exist. */
  rate: number | null
  overdueGuards: number
  totalGuards: number
  /** Trailing rate %s (oldest first) for the TrendSparkline; [] until snapshots accrue. */
  sparkline: Array<number | null>
  /** Rate delta in percentage points vs ~4 weeks ago; null until a baseline exists. */
  deltaPts: number | null
}

// ---------------------------------------------------------------------------
// DAR Flexible Pool (§3.8) — LIVE
// ---------------------------------------------------------------------------

export type DarCoverageItem = {
  /** dar_supervisor_coverage row id (stable list key) */
  id: string
  supervisorName: string
  detachmentName: string
  /** YYYY-MM-DD — last day of the coverage window */
  until: string
}

export type DarFlexiblePoolData = HealthCardBase & {
  /** Distinct supervisors with an active coverage window today */
  supervisorsCovering: number
  /** Distinct detachments covered today */
  detachmentsCovered: number
  /** Up to 5 active coverage rows, soonest-expiring first */
  coverageItems: DarCoverageItem[]
  /** Total active coverage rows today (may exceed coverageItems.length) */
  coverageTotal: number
  /** Enrolled detachments where today's pool ≠ IDOF (DS or NS overshoot/shortfall) */
  mismatchCount: number
  /** Total enrolled detachments evaluated */
  enrolledCount: number
}

// ---------------------------------------------------------------------------
// Orchestrator result
// ---------------------------------------------------------------------------

export type HealthTrendsResult = {
  donut: WorkforceDonutData | null
  tenure: TenureTierData | null
  attrition: AttritionMixData | null
  hiring: HiringFunnelData | null
  uniforms: UniformReleasesData | null
  manhourTrend: ManhourTrendData | null
  idofCoverage: IdofCoverageTrendData | null
  scorecard: ComplianceScorecardData | null
  darPool: DarFlexiblePoolData | null
  recertCompliance: RecertComplianceData | null
  asOfMs: number
}

// NOTE: no HealthCardDef registry type — the orchestrator in load.ts types its
// card map inline (YAGNI; mirrors how anomalies' registry stays module-local).
export type { AdminClassification }
