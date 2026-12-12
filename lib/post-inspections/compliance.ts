// lib/post-inspections/compliance.ts
//
// Pure compliance math for the Post Inspections audit page (PR4).
// Client-safe: no server imports. The RPC (get_inspection_compliance)
// produces ComplianceCell rows; everything here derives display state
// from them — banding, tiles, scorecards, matrix grouping, and the
// filed_at range that corresponds to an effective inspection day.

import { isCellDue, type DueClock } from './coverage'
import type { InspectionShift } from './types'

/** One RPC row: an (assignment × day) cell. */
export type ComplianceCell = {
  assignment_id: string
  supervisory_post_id: string
  area_code: string
  area_name: string
  shift: InspectionShift
  day: string // 'YYYY-MM-DD'
  filed: number
  required: number
  supervisor_employee_id: string | null
  supervisor_name: string | null
  dar_filed: boolean
}

export type ComplianceBand = 'green' | 'amber' | 'red' | 'zero' | 'na'

/** Capped percentage for a cell; null when required is 0 (not applicable). */
export function cellPct(filed: number, required: number): number | null {
  if (required <= 0) return null
  return Math.min(100, Math.round((filed / required) * 100))
}

/** Spec thresholds: >=85 green / 60-84 amber / 1-59 red / 0 distinct. */
export function complianceBand(filed: number, required: number): ComplianceBand {
  const pct = cellPct(filed, required)
  if (pct === null) return 'na'
  if (filed === 0) return 'zero'
  if (pct >= 85) return 'green'
  if (pct >= 60) return 'amber'
  return 'red'
}

/** Raw counts label — over-filing shows as '5/4', never a >100 pct. */
export function formatCellCount(filed: number, required: number): string {
  return `${filed}/${required}`
}

/**
 * Checks label for a scorecard / the 'Checks filed' tile. The main text is credited/required (credited = Σ
 * min(filed, required) per due cell, the numerator of the score), so over-filing can't read like '823/224'. Checks
 * filed beyond the credited count are returned as `extra` (0 when none) for a separate muted '+N extra' note.
 */
export function formatCreditedChecks(credited: number, required: number, filed: number): { text: string; extra: number } {
  return { text: `${credited}/${required}`, extra: Math.max(0, filed - credited) }
}

/**
 * UTC instant range [gteUtc, ltUtc) of filed_at values whose EFFECTIVE
 * inspection date is `day` for the given shift. Inverse of the recompute
 * rule (rounds.ts:inspectionDateForShift): DS occupies its own PHT calendar
 * day; NS occupies noon PHT of `day` to noon PHT of the next day.
 */
export function effDateUtcRange(shift: InspectionShift, day: string): { gteUtc: string; ltUtc: string } {
  const startMs = Date.parse(`${day}T00:00:00Z`) - 8 * 3600 * 1000 // 00:00 PHT in UTC
  const noonOffset = shift === 'NS' ? 12 * 3600 * 1000 : 0
  const gte = startMs + noonOffset
  const lt = gte + 24 * 3600 * 1000
  return { gteUtc: new Date(gte).toISOString(), ltUtc: new Date(lt).toISOString() }
}

export type ComplianceTiles = {
  overallPct: number | null
  totalFiled: number
  totalRequired: number
  /** Σ min(filed, required) per due cell: the numerator of overallPct. */
  totalCredited: number
  zeroAreaDays: number
}

/**
 * Stat tiles over DUE cells only (coverage.ts:isCellDue — shifts that have
 * ended; a shift still running or not yet started never counts against the
 * period). Overall pct uses min(filed, required) per cell so over-filing
 * in one area can't mask a zero in another.
 */
export function aggregateTiles(cells: ComplianceCell[], clock: DueClock): ComplianceTiles {
  const past = cells.filter((c) => isCellDue(c, clock.nowMs, clock.windows))
  let filed = 0, required = 0, credited = 0, zero = 0
  for (const c of past) {
    filed += c.filed
    required += c.required
    credited += Math.min(c.filed, c.required)
    if (c.required > 0 && c.filed === 0) zero += 1
  }
  return {
    overallPct: required > 0 ? Math.round((credited / required) * 100) : null,
    totalFiled: filed,
    totalRequired: required,
    totalCredited: credited,
    zeroAreaDays: zero,
  }
}

/** Band for the aggregate overall percentage — same thresholds as
 *  complianceBand, applied to aggregateTiles output (whose per-cell credit
 *  cap keeps overallPct ≤ 100). Drives the Detachments-tab card chip. */
export function overallBand(tiles: ComplianceTiles): ComplianceBand {
  if (tiles.overallPct === null) return 'na'
  if (tiles.totalFiled === 0) return 'zero'
  if (tiles.overallPct >= 85) return 'green'
  if (tiles.overallPct >= 60) return 'amber'
  return 'red'
}

/** Scorecard bucket key for cells with no attributable supervisor — either no
 *  DAR filed that day, or a DAR filed with the supervisory post unmanned. */
export const NO_DAR_KEY = '__no_dar__'

/** Human label for who's answerable for a cell — distinguishes a missing
 *  DAR from a DAR whose supervisory post was unmanned that day. */
export function cellAttributionLabel(cell: Pick<ComplianceCell, 'dar_filed' | 'supervisor_employee_id' | 'supervisor_name'>): string {
  if (!cell.dar_filed) return 'No DAR filed'
  if (!cell.supervisor_employee_id) return 'Supervisory post unmanned'
  return cell.supervisor_name ?? 'Unknown'
}

export type SupervisorScorecard = {
  employeeId: string // employee id or NO_DAR_KEY
  name: string
  filed: number
  required: number
  /** Σ min(filed, required) per due cell: the numerator of pct. */
  credited: number
  pct: number | null
  areaDays: number
  zeroDays: number
}

/**
 * Per-supervisor rollup over DUE cells (isCellDue). Attribution = the DAR entry on
 * the assignment's supervisory post for that day (RPC join); cells with no
 * attributable supervisor — no DAR filed, OR a DAR filed but the supervisory
 * post unmanned (`dar_filed=true, supervisor_employee_id=null`) — both land
 * in the single NO_DAR ('Unattributed') bucket. Use `cellAttributionLabel`
 * for the per-cell label that distinguishes the two cases. People sort
 * worst-pct first; NO_DAR is always last.
 */
export function buildScorecards(cells: ComplianceCell[], clock: DueClock): SupervisorScorecard[] {
  const byKey = new Map<string, SupervisorScorecard>()
  // Same credited math as the tiles (min(filed, required) per cell), accumulated
  // on the card in the same single pass — no second cells-array rescan per card.
  for (const c of cells) {
    if (!isCellDue(c, clock.nowMs, clock.windows)) continue
    const key = c.supervisor_employee_id ?? NO_DAR_KEY
    const name = c.supervisor_employee_id ? (c.supervisor_name ?? 'Unknown') : 'Unattributed'
    const card = byKey.get(key) ?? {
      employeeId: key, name, filed: 0, required: 0, credited: 0, pct: null, areaDays: 0, zeroDays: 0,
    }
    card.filed += c.filed
    card.required += c.required
    card.areaDays += 1
    if (c.required > 0 && c.filed === 0) card.zeroDays += 1
    byKey.set(key, card)
    card.credited += Math.min(c.filed, c.required)
  }
  const cards = [...byKey.values()]
  for (const card of cards) {
    card.pct = card.required > 0 ? Math.round((card.credited / card.required) * 100) : null
  }
  return cards.sort((a, b) => {
    if (a.employeeId === NO_DAR_KEY) return 1
    if (b.employeeId === NO_DAR_KEY) return -1
    return (a.pct ?? 101) - (b.pct ?? 101)
  })
}

export type MatrixRow = {
  assignmentId: string
  areaCode: string
  areaName: string
  shift: InspectionShift
  cells: ComplianceCell[] // in day order (RPC emits ordered)
}

/** Matrix rows: one per assignment, DS section before NS, RPC order kept. */
export function groupCellsByAssignment(cells: ComplianceCell[]): MatrixRow[] {
  const rows = new Map<string, MatrixRow>()
  for (const c of cells) {
    const row = rows.get(c.assignment_id) ?? {
      assignmentId: c.assignment_id, areaCode: c.area_code,
      areaName: c.area_name, shift: c.shift, cells: [],
    }
    row.cells.push(c)
    rows.set(c.assignment_id, row)
  }
  return [...rows.values()].sort((a, b) =>
    a.shift === b.shift ? 0 : a.shift === 'DS' ? -1 : 1)
}

/**
 * Calendar half-month containing `today` — the period fallback when no
 * seeded payroll_periods row covers today (lib/sa-payroll/periods.ts rows
 * are the primary source).
 */
export function fallbackHalfMonth(today: string): { start: string; end: string } {
  const [y, m, d] = today.split('-').map(Number)
  const mm = String(m).padStart(2, '0')
  if (d <= 15) return { start: `${y}-${mm}-01`, end: `${y}-${mm}-15` }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate() // day 0 of next month
  return { start: `${y}-${mm}-16`, end: `${y}-${mm}-${String(lastDay).padStart(2, '0')}` }
}
