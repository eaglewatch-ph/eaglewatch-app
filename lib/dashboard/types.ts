// lib/dashboard/types.ts
// Type definitions for the V3 admin dashboard registry and primitives.

import type { AdminClassification } from '@/lib/admin-rbac/sections'

export type SectionKey =
  | 'deployment'
  | 'sa'
  | 'supervisor'
  | 'accounting'
  | 'materials'
  | 'manhour'
  | 'discipline'
  | 'health-trends'
  | 'medical'

export type Severity = 'ok' | 'warn' | 'danger'

export type AccentColor = 'blue' | 'purple' | 'teal' | 'green' | 'amber' | 'indigo' | 'rose'

export type CardKey =
  | 'pending-guard-requests'
  | 'pending-guard-movements'
  | 'dar-submission-missing'
  | 'idof-gaps-now'
  | 'lacking-regular-guards'
  | 'lacking-relievers'
  | 'sas-do-overdue'
  | 'sa-stores-overdue'
  | 'dmc-cells-pending'
  | 'dmc-deadlines-today'
  | 'uirs-open'
  | 'dtr-confirmations-pending'
  | 'payroll-batches-at-cutoff'
  | 'salary-release-today'
  | 'uniform-releases-pending'
  | 'beyond-12-hour-breaches'
  | 'beyond-12-awaiting-ack'
  | 'overdue-nc-tags'
  | 'activity-stream'
  | 'anomalies'
  | 'expiry-calendar'
  | 'awol-cases'
  | 'out-guards-today'
  | 'augmentation-exposure'
  | 'deployment-stats'
  // Sprint 8 — Health & Trends
  | 'workforce-status-donut'
  | 'tenure-tiers'
  | 'attrition-mix'
  | 'hiring-funnel'
  | 'website-sales-funnel'
  | 'website-recruitment-funnel'
  | 'manhour-trend'
  | 'idof-coverage-trend'
  | 'compliance-scorecard'
  | 'dar-flexible-pool'
  | 'recert-compliance'
  // Sprint 8 — Materials upgrade
  | 'uniform-releases-detail'
  | 'ddo-compliance'
  | 'ddo-automation'
  // Map PR6b — Workforce lens
  | 'rtb-hotspots'
  // Account hygiene
  | 'guards-multiple-logins'
  // McDo Stores polish PR4
  | 'mcdo-shift-mix'
  | 'ps-shift-mix'                              // PS Stores PR3
  | 'medical-docs'                              // 201 Medical Digest PR3

export type CardSeverityRule = {
  warnAt: number
  dangerAt: number
}

export type CardData = {
  heroNum: number | string
  severity: Severity
  items: Array<{
    id: string
    name: string
    subText?: string
    rightLabel?: string
    rightSeverity?: Severity
    href?: string
  }>
  asOfMs: number       // server-side timestamp when the data was computed
  viewAllHref: string
  emptyMessage?: string
}

export type CardDef = {
  key: CardKey
  title: string
  subtitle: string                            // MUST include severity rule (>=N = red)
  sections: SectionKey[]                       // 1+ sections (multi-section supported)
  classifications: AdminClassification[]       // empty = visible to all admins
  severity: CardSeverityRule
  staleAfterMs: number                          // 60_000 default; 300_000 for realtime cards (Phase 2+)
}

export type SectionDef = {
  key: SectionKey
  label: string
  icon: string                                  // emoji for now
  accentColor: AccentColor                       // tailwind color class
  classifications: AdminClassification[]         // for visibility gating of the section header itself
}

export type DashboardPrefs = {
  user_id: string
  section_state: Partial<Record<SectionKey, 'expanded' | 'collapsed'>>
  inbox_last_seen_at: string | null
  inbox_priority_filter: 'all' | 'critical' | 'high' | 'medium' | 'low'
  announcement_dismissed_id: string | null
  pinned_cards: CardKey[]
  hidden_cards: CardKey[]
  updated_at: string
}
