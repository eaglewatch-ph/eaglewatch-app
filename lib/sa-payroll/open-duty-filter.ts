// lib/sa-payroll/open-duty-filter.ts
//
// PURE and client-safe (a 'use client' file imports it at runtime): type-only imports plus ./open-duty-shared.
// URL filters for the Open duties tab + the rule that decides which scan window a requested period needs.

import type { SaPeriod } from './periods'
import type { BacklogRow } from './open-duty-backlog'
import { OPEN_DUTY_WINDOWS, DEFAULT_OPEN_DUTY_WINDOW, OPEN_DUTY_KIND_LABEL, type OpenDutyKind } from './open-duty-shared'

type WindowSize = 6 | 12 | 24

export type OpenDutyFilter = { saId: string | null; periodId: string | null; kind: OpenDutyKind | null; window: WindowSize }

export function parseOpenDutyFilter(sp: Record<string, string | undefined>): OpenDutyFilter {
  const n = parseInt(sp.window ?? '', 10)
  const window = ((OPEN_DUTY_WINDOWS as readonly number[]).includes(n) ? n : DEFAULT_OPEN_DUTY_WINDOW) as WindowSize
  const kind = sp.kind && Object.prototype.hasOwnProperty.call(OPEN_DUTY_KIND_LABEL, sp.kind) ? (sp.kind as OpenDutyKind) : null
  return { saId: sp.sa || null, periodId: sp.period || null, kind, window }
}

/** Query params for the filter; defaults are dropped so a clean URL means a clean filter. */
export function openDutyFilterParams(f: OpenDutyFilter): Record<string, string> {
  const out: Record<string, string> = {}
  if (f.saId) out.sa = f.saId
  if (f.periodId) out.period = f.periodId
  if (f.kind) out.kind = f.kind
  if (f.window !== DEFAULT_OPEN_DUTY_WINDOW) out.window = String(f.window)
  return out
}

export type PeriodScope =
  | { kind: 'window'; window: { start: string; end: string }; windowSize: WindowSize }   // smallest option >= the chosen one that contains the period
  | { kind: 'too_old' }          // not within the 24 most recent finished periods
  | { kind: 'not_started' }      // period starts after today

/** `canonical` is the deduped SA period (from resolveRequestedPeriod). Current period -> the chosen size. */
export function scopeForWindow(canonical: SaPeriod, allPeriods: SaPeriod[], today: string, chosen: WindowSize): PeriodScope {
  const window = { start: canonical.start_date, end: canonical.end_date }
  if (canonical.start_date > today) return { kind: 'not_started' }
  if (canonical.end_date >= today) return { kind: 'window', window, windowSize: chosen }   // the current period
  const elapsed = allPeriods.filter((p) => p.end_date < today)                              // newest first
  for (const size of OPEN_DUTY_WINDOWS) {
    if (size < chosen) continue
    if (elapsed.slice(0, size).some((p) => p.start_date === window.start && p.end_date === window.end)) {
      return { kind: 'window', window, windowSize: size }
    }
  }
  return { kind: 'too_old' }
}

export function filterBacklogRows<R extends BacklogRow>(
  rows: R[],
  f: { saId: string | null; kind: OpenDutyKind | null; periodWindow: { start: string; end: string } | null },
): R[] {
  return rows.filter((r) =>
    (!f.saId || r.saId === f.saId) &&
    (!f.kind || r.kind === f.kind) &&
    (!f.periodWindow || r.periods.some((p) => p.periodStart === f.periodWindow!.start && p.periodEnd === f.periodWindow!.end)),
  )
}
