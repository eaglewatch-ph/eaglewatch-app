// app/dashboard/reports/securityassistant/payroll/stats/types.ts
// Plain serializable shapes passed from the server page to the client view.

import type { SaPayrollKpis, SaActivityCounts, SaTrendPoint } from '@/lib/sa-payroll/stats'
import type { CoverupPaySummary } from '@/lib/sa-payroll/coverup-reviews'

export type IdleGapRow = { workDate: string; startAt: string; endAt: string; mins: number }

export type SaStatsRowData = {
  saId: string
  name: string
  /** True when a source read for this SA failed: kpis/counts/bins/gaps are zero PLACEHOLDERS, never to be shown or summed. */
  hoursUnavailable: boolean
  kpis: SaPayrollKpis
  counts: SaActivityCounts
  /** 'draft' | 'submitted' | 'approved' | 'denied' | 'unknown' (status read failed) */
  reviewStatus: string
  idleGaps: IdleGapRow[]
  /** 24 PHT hour bins of idle minutes (heatmap row) */
  bins: number[]
  /** Longest run of consecutive PHT calendar days with ≥1 SA duty (cover-up excluded) */
  streakDays: number
  /** Cover-up pay-status counts (unreviewed = via_guard_payroll). */
  coverupPay: CoverupPaySummary
}

/** A trend point; `unavailable` = that period's ledger was incomplete (its numbers are placeholders). */
export type SaTrendPointData = SaTrendPoint & { unavailable: boolean }

export type SaTrendRowData = {
  saId: string
  name: string
  points: SaTrendPointData[]   // oldest → newest
}

export type StatsPeriod = { id: string; period_code: string; start_date: string; end_date: string }

export type StatsViewProps = {
  mode: 'rollup' | 'detail' | 'self'
  period: StatsPeriod
  periods: StatsPeriod[]
  rows: SaStatsRowData[]        // rollup: all SAs; detail/self: the one SA
  trends: SaTrendRowData[]
  pdfHref: string | null        // elevated only
  gridHrefBase: string          // '/dashboard/reports/securityassistant/payroll'
  statsHrefBase: string         // '/dashboard/reports/securityassistant/payroll/stats'
  /** sa_payroll_idle_anomaly_pct setting — Idle % cell tints amber at/over this. 0 = off. */
  idleAnomalyPct: number
}
