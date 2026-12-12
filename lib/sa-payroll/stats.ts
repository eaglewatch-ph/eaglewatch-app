// lib/sa-payroll/stats.ts
// Pure LedgerSummary → dashboard-KPI mapping. PR 1 ships the skeleton;
// PR 2's stats dashboard (admin roll-up + SA self-view) consumes it.

import type { Duty, LedgerSummary } from './duty-ledger'

export type SaPayrollKpis = {
  workedMins: number
  regularMins: number
  otMins: number
  activeMins: number
  idleMins: number
  idlePct: number                    // idle ÷ worked, whole %
  bucketMins: { mcdo: number; operation: number; admin: number }
  dutyCount: number
  dayOffCount: number
  dayOffWorkMins: number             // worked minutes that fell on a day-off
  coverupCount: number
  coverupMins: number
  openDutyCount: number
}

export function ledgerToKpis(summary: LedgerSummary): SaPayrollKpis {
  const t = summary.totals
  return {
    workedMins: t.workedMins,
    regularMins: t.regularMins,
    otMins: t.otMins,
    activeMins: t.activeMins,
    idleMins: t.idleMins,
    idlePct: t.workedMins > 0 ? Math.round((t.idleMins / t.workedMins) * 100) : 0,
    bucketMins: { ...t.bucketMins },
    dutyCount: summary.duties.length,
    dayOffCount: t.dayOffCount,
    dayOffWorkMins: t.dayOffWorkMins,
    coverupCount: t.coverupCount,
    coverupMins: t.coverupMins,
    openDutyCount: t.openDutyCount,
  }
}

export function rollupKpis(list: SaPayrollKpis[]): SaPayrollKpis {
  const zero: SaPayrollKpis = {
    workedMins: 0, regularMins: 0, otMins: 0, activeMins: 0, idleMins: 0, idlePct: 0,
    bucketMins: { mcdo: 0, operation: 0, admin: 0 },
    dutyCount: 0, dayOffCount: 0, dayOffWorkMins: 0, coverupCount: 0, coverupMins: 0, openDutyCount: 0,
  }
  const out = list.reduce((acc, k) => ({
    ...acc,
    workedMins: acc.workedMins + k.workedMins,
    regularMins: acc.regularMins + k.regularMins,
    otMins: acc.otMins + k.otMins,
    activeMins: acc.activeMins + k.activeMins,
    idleMins: acc.idleMins + k.idleMins,
    bucketMins: {
      mcdo: acc.bucketMins.mcdo + k.bucketMins.mcdo,
      operation: acc.bucketMins.operation + k.bucketMins.operation,
      admin: acc.bucketMins.admin + k.bucketMins.admin,
    },
    dutyCount: acc.dutyCount + k.dutyCount,
    dayOffCount: acc.dayOffCount + k.dayOffCount,
    dayOffWorkMins: acc.dayOffWorkMins + k.dayOffWorkMins,
    coverupCount: acc.coverupCount + k.coverupCount,
    coverupMins: acc.coverupMins + k.coverupMins,
    openDutyCount: acc.openDutyCount + k.openDutyCount,
  }), zero)
  out.idlePct = out.workedMins > 0 ? Math.round((out.idleMins / out.workedMins) * 100) : 0
  return out
}

export type SaActivityCounts = {
  spCount: number
  detCount: number
  incidentCount: number
  otherCount: number
  offDutyCount: number
}

export function activityCounts(summary: LedgerSummary): SaActivityCounts {
  const c: SaActivityCounts = { spCount: 0, detCount: 0, incidentCount: 0, otherCount: 0, offDutyCount: 0 }
  for (const a of summary.activities) {
    if (a.kind === 'inspection_sp') c.spCount++
    else if (a.kind === 'inspection_det') c.detCount++
    else if (a.kind === 'incident') c.incidentCount++
    else c.otherCount++
    if (a.offDuty) c.offDutyCount++
  }
  return c
}

const MIN_MS = 60_000
const HOUR_MS = 60 * MIN_MS
const PHT_OFFSET_MS = 8 * HOUR_MS

/**
 * 24 PHT hour-of-day bins of idle minutes across all duties' idle gaps,
 * minute-weighted (a gap spanning an hour boundary splits across bins).
 * Feeds the stats-page idle heatmap.
 */
export function buildIdleHourHistogram(duties: Duty[]): number[] {
  const bins = new Array<number>(24).fill(0)
  for (const d of duties) {
    for (const g of d.idleGaps) {
      let cur = Date.parse(g.startAt) + PHT_OFFSET_MS
      const end = Date.parse(g.endAt) + PHT_OFFSET_MS
      while (cur < end) {
        const hourEnd = Math.floor(cur / HOUR_MS) * HOUR_MS + HOUR_MS
        const chunk = Math.min(end, hourEnd)
        bins[new Date(cur).getUTCHours()] += (chunk - cur) / MIN_MS
        cur = chunk
      }
    }
  }
  return bins.map((m) => Math.round(m))
}

export type SaTrendPoint = {
  periodId: string
  periodCode: string
  workedMins: number
  idleMins: number
  otMins: number
  openDutyCount: number
}

/**
 * Longest run of consecutive PHT calendar dates with at least one SA duty in
 * the loaded period. Cover-up guard duty deliberately excluded (it's guard
 * work, not SA duty). Mirrors the guard-fatigue "streak" concept, but pure
 * over ledger duties — no RPC.
 */
export function maxConsecutiveDutyDays(duties: Pick<Duty, 'workDate'>[]): number {
  const days = [...new Set(duties.map((d) => d.workDate))].sort()
  let best = 0
  let run = 0
  let prevMs = NaN
  for (const day of days) {
    const ms = Date.parse(day + 'T12:00:00Z') // noon anchor — stable across zones
    run = ms - prevMs === 86_400_000 ? run + 1 : 1
    prevMs = ms
    if (run > best) best = run
  }
  return best
}

export function summaryToTrendPoint(periodId: string, periodCode: string, summary: LedgerSummary): SaTrendPoint {
  const t = summary.totals
  return {
    periodId,
    periodCode,
    workedMins: t.workedMins,
    idleMins: t.idleMins,
    otMins: t.otMins,
    openDutyCount: t.openDutyCount,
  }
}

// ── Failed ledger reads ──────────────────────────────────────────────────────
// A ledger built from a failed source query understates hours, so its SA is shown as unavailable ("—"), never as zero, and
// is left out of every total (stats page + PDF share these).

/** Title / aria text on a "—" cell whose hours could not be read. */
export const HOURS_UNAVAILABLE_TITLE = "Couldn't load hours"

/** Amber note when the payroll settings read fell back to defaults — regular/OT/idle figures use the defaults. */
export const SETTINGS_FALLBACK_NOTE = "Using default settings — couldn't load payroll settings"

/** Red note on the stats page ("reload the page") / the PDF ("re-export once it loads") when `unavailable` of `total` SAs have no readable hours. */
export function hoursUnavailableNote(unavailable: number, total: number, surface: 'page' | 'pdf' = 'page'): string {
  const next = surface === 'pdf' ? 'Re-export once it loads.' : 'Reload the page.'
  if (total === 1) return `Couldn't load hours for this period — shown as "—", not zero. ${next}`
  return `Couldn't load hours for ${unavailable} of ${total} SAs — shown as "—" and left out of the totals. ${next}`
}

/** Roll-up of the rows whose hours were read; the rest are counted, never summed as zero. */
export function rollupAvailableKpis(
  rows: ReadonlyArray<{ hoursUnavailable: boolean; kpis: SaPayrollKpis }>,
): { kpis: SaPayrollKpis; excluded: number } {
  const readable = rows.filter((r) => !r.hoursUnavailable)
  return { kpis: rollupKpis(readable.map((r) => r.kpis)), excluded: rows.length - readable.length }
}

/** A trend point for a period whose ledger was incomplete: zeros are placeholders — the flag says not to read them. */
export function unavailableTrendPoint(periodId: string, periodCode: string): SaTrendPoint & { unavailable: true } {
  return { periodId, periodCode, workedMins: 0, idleMins: 0, otMins: 0, openDutyCount: 0, unavailable: true }
}
