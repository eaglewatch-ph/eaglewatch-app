// lib/dashboard/website-funnel/types.ts
// Pure types + tiny formatters for the website lead-funnel analytics.
// No server imports — safe in pure compute, client components, and RSC.

export type FunnelKind = 'sales' | 'recruitment'

export const SALES_STAGES = ['new', 'contacted', 'qualified', 'quoted', 'won'] as const
export const RECRUITMENT_STAGES = ['new', 'screening', 'interview', 'hired'] as const
export const SALES_LOST = 'lost'
export const RECRUITMENT_REJECTED = 'rejected'

export const STAGE_LABELS: Record<string, string> = {
  new: 'New', contacted: 'Contacted', qualified: 'Qualified', quoted: 'Quoted', won: 'Won', lost: 'Lost',
  screening: 'Screening', interview: 'Interview', hired: 'Hired', rejected: 'Rejected',
}

export function stagesFor(kind: FunnelKind): readonly string[] {
  return kind === 'sales' ? SALES_STAGES : RECRUITMENT_STAGES
}
export function terminalNegativeFor(kind: FunnelKind): string {
  return kind === 'sales' ? SALES_LOST : RECRUITMENT_REJECTED
}

export type FunnelRow = {
  id: string
  createdAtMs: number
  status: string
  name: string
  assignedTo: string | null
  meta: Record<string, any>
}

export type StageStat = {
  stage: string
  label: string
  reach: number
  openNow: number
  conversionPct: number | null
  medianDwellDays: number | null
  dwellSampleSize: number
}

export type ThroughputBucket = { weekStartIso: string; created: number; won: number }
export type SourceStat = { source: string; total: number; won: number; conversionPct: number | null }
export type OutcomeRef = { leadId: string; leadName: string; targetId: string; targetName: string | null }

export type FunnelSummary = {
  kind: FunnelKind
  asOfMs: number
  windowDays: number | null
  total: number
  openTotal: number
  wonTotal: number
  lostTotal: number
  decidedTotal: number
  overallConversionPct: number | null
  winRatePct: number | null
  lossRatePct: number | null
  stages: StageStat[]
  throughput: ThroughputBucket[]
  sources: SourceStat[]
  unassignedOpen: number
  loopClosedCount: number
  loopOpenCount: number
  loopRefs: OutcomeRef[]
  proposalsSentCount: number
  surveysScheduledCount: number
  offersAcceptedCount: number
  withDocumentsCount: number
}

export const fmtPct = (n: number | null): string => (n == null ? '—' : `${Math.round(n * 100)}%`)
export const fmtDays = (n: number | null): string => (n == null ? '—' : `${n.toFixed(1)}d`)
