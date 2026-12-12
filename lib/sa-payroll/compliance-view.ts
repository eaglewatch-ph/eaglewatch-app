// lib/sa-payroll/compliance-view.ts
//
// PURE and client-safe on purpose (NO `import 'server-only'`): the shared Compliance inputs + the open-duty backlog →
// everything the Compliance matrix renders (filtered, worst-first rows; per-cell open-duty badges; the summary strip).
// Only TYPE imports from the server modules, plus the dependency-free obligations / open-duty-shared helpers, so a
// client file may type against this module. The page builds the view on the server and only plain data crosses.
//
// Honest states: a cell the scan could not answer is `unknown` (rendered "?"), never zero, and `openOnly` must not hide
// an SA whose cells are unknown.

import type { ComplianceInputs } from './compliance-inputs'
import type { Backlog } from './open-duty-backlog'
import { computeComplianceRows, OWED_STATUSES, type ComplianceRow } from './obligations'
import { cellKeyOf } from './open-duty-shared'
import { diffDaysPHT } from '@/lib/datetime/pht'

export type ComplianceParams = { windowSize: 6 | 12 | 24; gapsOnly: boolean; openOnly: boolean }

/** `ok` = the scan answered for this cell (count may be 0); `unknown` = it did not. */
export type CellBadge = { state: 'ok'; openDutyCount: number; onDutyNow: boolean } | { state: 'unknown' }

export type ComplianceSummary = {
  saCount: number
  sasWithGaps: number
  totalElapsedCells: number
  totalSubmitted: number
  totalOverdue: number
  /** Cells excluded from the rate because they predate the SA's first sound-off. */
  totalPreData: number
  rate: number | null
}

export type OpenSummary = {
  /** false = the scan was unavailable: every number below is unknown, not zero. */
  available: boolean
  /** Distinct open sound-offs touching a DISPLAYED (elapsed) cell. null = unknown. */
  openSoundoffs: number | null
  /** Displayed cells holding at least one open duty (a sound-off spanning two cells counts in both). null = unknown. */
  blockedPeriods: number | null
  /** Distinct blocking sound-offs in the (undisplayed) current period that no displayed cell already counts. */
  currentPeriodOpen: number
}

export type ComplianceView = {
  /** filtered + worst-first */
  rows: ComplianceRow[]
  /** key = cellKeyOf(saId, period.start_date); displayed, non-pre-data, owed cells only */
  badges: Record<string, CellBadge>
  summary: ComplianceSummary
  openSummary: OpenSummary
}

export function buildComplianceView(a: { inputs: ComplianceInputs; backlog: Backlog; params: ComplianceParams }): ComplianceView {
  const { inputs, backlog, params } = a
  // Displayed = the elapsed window (the current period rides in inputs.cells only so the scan can see it).
  const displayedStarts = new Set(inputs.periods.map((p) => p.start_date))
  const displayedCells = inputs.cells.filter((c) => displayedStarts.has(c.period.start_date))
  const saIds = inputs.roster.map((r) => r.id)
  const rows = computeComplianceRows(displayedCells, saIds)

  const badges: Record<string, CellBadge> = {}
  for (const c of displayedCells) {
    if (c.preData || !OWED_STATUSES.includes(c.status)) continue
    const key = cellKeyOf(c.saId, c.period.start_date)
    const st = backlog.available ? backlog.cellStates.get(key) : undefined
    badges[key] = st ? (st.state === 'ok' ? { state: 'ok', openDutyCount: st.openDutyCount, onDutyNow: st.onDutyNow } : { state: 'unknown' }) : { state: 'unknown' }
  }

  // openOnly keeps an SA with a blocking cell OR any unknown cell (a failed scan must not hide anyone). With the scan
  // unavailable everything is unknown, so the filter has nothing true to say and is skipped altogether.
  const hasOpenOrUnknown = (saId: string) => displayedCells.some((c) => {
    const b = badges[cellKeyOf(c.saId, c.period.start_date)]
    return c.saId === saId && !!b && (b.state === 'unknown' || b.openDutyCount > 0)
  })
  const nameById = new Map(inputs.roster.map((r) => [r.id, r.full_name]))
  // Worst first: most outstanding periods, then the oldest gap, then name.
  const ordered = rows
    .filter((r) => !params.gapsOnly || r.owedCount > 0)
    .filter((r) => !params.openOnly || !backlog.available || hasOpenOrUnknown(r.saId))
    .sort((x, y) =>
      y.owedCount - x.owedCount ||
      (x.oldestOwedStart ?? '9999').localeCompare(y.oldestOwedStart ?? '9999') ||
      (nameById.get(x.saId) ?? '').localeCompare(nameById.get(y.saId) ?? ''))

  const totalElapsedCells = rows.reduce((n, r) => n + r.elapsedCount, 0)
  const totalSubmitted = rows.reduce((n, r) => n + r.submittedCount, 0)
  const summary: ComplianceSummary = {
    saCount: rows.length,
    sasWithGaps: rows.filter((r) => r.owedCount > 0).length,
    totalElapsedCells,
    totalSubmitted,
    totalOverdue: rows.reduce((n, r) => n + r.overdueCount, 0),
    totalPreData: rows.reduce((n, r) => n + r.preDataCount, 0),
    rate: totalElapsedCells === 0 ? null : Math.round((totalSubmitted / totalElapsedCells) * 100),
  }

  return { rows: ordered, badges, summary, openSummary: openSummaryOf(inputs, backlog, displayedStarts) }
}

function openSummaryOf(inputs: ComplianceInputs, backlog: Backlog, displayedStarts: Set<string>): OpenSummary {
  if (!backlog.available) return { available: false, openSoundoffs: null, blockedPeriods: null, currentPeriodOpen: 0 }
  const currentStart = inputs.currentPeriod?.start_date ?? null
  const inDisplayed = new Set<string>()
  const inCurrentOnly = new Set<string>()
  for (const r of backlog.rows) {
    if (r.periods.some((p) => displayedStarts.has(p.periodStart))) inDisplayed.add(r.soundoffId)
    else if (currentStart && r.periods.some((p) => p.periodStart === currentStart)) inCurrentOnly.add(r.soundoffId)
  }
  let blocked = 0
  for (const [key, st] of backlog.cellStates) {
    const start = key.slice(key.indexOf('|') + 1)
    if (st.state === 'ok' && st.openDutyCount > 0 && displayedStarts.has(start)) blocked++
  }
  return { available: true, openSoundoffs: inDisplayed.size, blockedPeriods: blocked, currentPeriodOpen: inCurrentOnly.size }
}

/** Days since each SA's last sound-off: a number, `null` = never filed one, `'unknown'` = the read failed (or did not
 *  return that SA) — never "never filed". `today` is the request's PHT date. */
export function lastSoundoffDaysBySa(
  saIds: string[],
  res: { ok: true; dates: Record<string, string | null> } | { ok: false },
  today: string,
): Record<string, number | null | 'unknown'> {
  const out: Record<string, number | null | 'unknown'> = {}
  for (const id of saIds) {
    if (!res.ok || !(id in res.dates)) { out[id] = 'unknown'; continue }
    const d = res.dates[id]
    out[id] = d ? Math.max(0, diffDaysPHT(d, today)) : null
  }
  return out
}

/** Period-window choices. Bi-monthly periods, so 6 ≈ a quarter and 24 ≈ two years. Default is the quarter: SA sound-off data
 *  only starts 2026-04-26, so wider default windows front-loaded the matrix with pre-data history. */
export const COMPLIANCE_WINDOW_OPTIONS = [6, 12, 24] as const
export const DEFAULT_COMPLIANCE_WINDOW = 6

/** The ONE parse of the Compliance URL params, used by the page AND the CSV action so a download can never describe a
 *  different set than the screen. */
export function parseComplianceParams(sp: { window?: string; gaps?: string; open?: string }): ComplianceParams {
  const n = parseInt(sp.window ?? '', 10)
  const windowSize = ((COMPLIANCE_WINDOW_OPTIONS as readonly number[]).includes(n) ? n : DEFAULT_COMPLIANCE_WINDOW) as 6 | 12 | 24
  return { windowSize, gapsOnly: sp.gaps === '1', openOnly: sp.open === '1' }
}

/** The params the CSV action replays (the inverse of parseComplianceParams). */
export function complianceExportParams(p: ComplianceParams): Record<string, string> {
  return { window: String(p.windowSize), ...(p.gapsOnly ? { gaps: '1' } : {}), ...(p.openOnly ? { open: '1' } : {}) }
}
