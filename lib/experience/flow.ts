// lib/experience/flow.ts
// Gained / lost / net flow math + 12-month trend, from facts joined to window episodes.
import { daysToYears, scopeDays } from './experience'
import { daysBetween } from './intervals'
import { isNeverStartedExit } from './constants'
import type {
  EpisodeRow, ExperienceScope, FlowKpis, GainedRow, GuardFact, LostRow, TrendPoint,
} from './types'

type Window = { start: string; end: string }
type NameFn = (id: string) => string
type CodeFn = (id: string) => string | null
type DetFn = (id: string | null) => string

function inWindow(d: string | null, w: Window): boolean {
  return d != null && d >= w.start && d <= w.end
}

/**
 * Years a gained guard brought in at (re)hire.
 * prior EW days = total EW minus the current open stint (os -> today);
 * fresh hire (no prior stint) => ~0. Rehire iff the effective earliest start
 * predates the current open stint.
 */
export function classifyGained(
  fact: GuardFact, hireDate: string, today: string, scope: ExperienceScope,
): { years: number; isRehire: boolean } {
  const currentStintDays = fact.os ? daysBetween(fact.os, today) : 0
  const priorEwDays = Math.max(0, fact.ew - currentStintDays)
  const outDays = scope === 'all' ? fact.out : 0
  const isRehire = fact.hs != null && fact.os != null && fact.hs < fact.os
  return { years: daysToYears(priorEwDays + outDays), isRehire }
}

/** Gained drill-down rows: guards with an episode starting in the window (deduped per guard).
 *  A back-out episode's start is NOT a gained event — the guard never
 *  reported for duty, so counting it fabricates a "New hire · 0.0 yrs" row,
 *  pads gainedCount and the trend's gained bucket, and can even hand the
 *  hire-event slot a back-out date over the guard's real in-window start. */
export function gainedRows(
  episodes: EpisodeRow[], factsById: Map<string, GuardFact>, window: Window,
  scope: ExperienceScope, today: string, name: NameFn, code: CodeFn, det: DetFn,
): GainedRow[] {
  // earliest window-start per guard = the "hire" event.
  const hireByGuard = new Map<string, string>()
  for (const e of episodes) {
    if (!inWindow(e.start_date, window) || e.start_date == null) continue
    if (isNeverStartedExit(e.exit_reason)) continue
    const prev = hireByGuard.get(e.employee_id)
    if (prev == null || e.start_date < prev) hireByGuard.set(e.employee_id, e.start_date)
  }
  const rows: GainedRow[] = []
  for (const [id, hireDate] of hireByGuard) {
    const f = factsById.get(id)
    if (!f) continue
    const { years: totalYears, isRehire } = classifyGained(f, hireDate, today, scope)
    const currentStintDays = f.os ? daysBetween(f.os, today) : 0
    const ewYears = daysToYears(Math.max(0, f.ew - currentStintDays))
    const outsideYears = scope === 'all' ? daysToYears(f.out) : 0
    rows.push({
      id, name: name(id), code: code(id), hireDate, isRehire,
      detachmentId: f.det, detachment: det(f.det),
      ewYears, outsideYears, totalYears,
    })
  }
  return rows.sort((a, b) => (a.hireDate < b.hireDate ? 1 : -1))
}

/** Lost drill-down rows: guards with a terminal episode closing in the window (deduped per guard). */
export function lostRows(
  episodes: EpisodeRow[], factsById: Map<string, GuardFact>, window: Window,
  scope: ExperienceScope, name: NameFn, code: CodeFn, det: DetFn,
): LostRow[] {
  // latest terminal close in window per guard = the exit event.
  const exitByGuard = new Map<string, EpisodeRow>()
  for (const e of episodes) {
    if (e.exit_reason == null || !inWindow(e.end_date, window)) continue
    const prev = exitByGuard.get(e.employee_id)
    if (prev == null || (e.end_date ?? '') > (prev.end_date ?? '')) exitByGuard.set(e.employee_id, e)
  }
  const rows: LostRow[] = []
  for (const [id, e] of exitByGuard) {
    const f = factsById.get(id)
    if (!f) continue
    const totalYearsLost = daysToYears(scopeDays(f, scope))
    // No start date on the closing episode → stint length is UNKNOWN (null),
    // not zero. A 0 here would be indistinguishable from a genuine same-week
    // exit and poisons the exit-timing median (see ExitTimingPoint).
    // A back-out's stint length is null too, even when both dates exist: the
    // span is paperwork lag, not service (isNeverStartedExit) — 195 of last
    // year's 1,014 dated exits were back-outs whose ~8-day "tenures" dragged
    // the median tenure-at-exit from 279 days down to 206.
    const tenureAtExitYears =
      e.start_date && e.end_date && !isNeverStartedExit(e.exit_reason)
        ? daysToYears(daysBetween(e.start_date, e.end_date)) : null
    const closingDet = e.detachment_id ?? f.det
    rows.push({
      id, name: name(id), code: code(id),
      exitDate: e.end_date as string, reason: e.exit_reason as string,
      detachmentId: closingDet, detachment: det(closingDet),
      tenureAtExitYears, totalYearsLost,
      subReason: e.exit_sub_reason ?? null,
    })
  }
  return rows.sort((a, b) => (a.exitDate < b.exitDate ? 1 : -1))
}

/** Flow KPI roll-up from the (already window-scoped) gained/lost rows. */
export function flowKpis(gained: GainedRow[], lost: LostRow[]): FlowKpis {
  const gainedYears = gained.reduce((s, r) => s + r.totalYears, 0)
  const lostYears = lost.reduce((s, r) => s + r.totalYearsLost, 0)
  const rehireYears = gained.filter(r => r.isRehire).reduce((s, r) => s + r.totalYears, 0)
  return {
    gainedYears,
    lostYears,
    netYears: gainedYears - lostYears,
    gainedCount: gained.length,
    lostCount: lost.length,
    rehireSharePct: gainedYears > 0 ? (rehireYears / gainedYears) * 100 : 0,
  }
}

/** Month key 'YYYY-MM' for the 12 months ending in `today`'s month (oldest first). */
export function trailing12Months(today: string): string[] {
  const [y, m] = today.split('-').map(Number)
  const months: string[] = []
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1))
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
  }
  return months
}

/** 12-month gained/lost/net years, bucketed by hire month / exit month. */
export function trendSeries(gained: GainedRow[], lost: LostRow[], today: string): TrendPoint[] {
  const months = trailing12Months(today)
  const gainedBy = new Map<string, number>()
  const lostBy = new Map<string, number>()
  for (const r of gained) {
    const k = r.hireDate.slice(0, 7)
    gainedBy.set(k, (gainedBy.get(k) ?? 0) + r.totalYears)
  }
  for (const r of lost) {
    const k = r.exitDate.slice(0, 7)
    lostBy.set(k, (lostBy.get(k) ?? 0) + r.totalYearsLost)
  }
  return months.map(month => {
    const g = gainedBy.get(month) ?? 0
    const l = lostBy.get(month) ?? 0
    return { month, gained: g, lost: l, net: g - l }
  })
}
