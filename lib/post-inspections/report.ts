// lib/post-inspections/report.ts
//
// Pure view-model builders for the PR8 Compliance Report PDF (Client Report +
// Internal Ops Record). Client-safe: no server imports. load-report.ts fetches
// raw rows; everything here shapes them so the Document JSX in
// lib/dashboard/export/pdf/PostInspectionsReportPdf.tsx stays dumb.
//
// Reuses the compliance helpers — never reimplements banding/tiles/scorecards.

import {
  aggregateTiles, buildScorecards, complianceBand, formatCellCount,
  groupCellsByAssignment, NO_DAR_KEY,
  type ComplianceBand, type ComplianceCell, type SupervisorScorecard,
} from './compliance'
import { cellState, isCellDue, type DueClock } from './coverage'
import type { FindingKind, FindingSeverity } from './findings'
import type { InspectionRoundWindow, InspectionShift } from './types'

export type ReportFindingStatus = 'open' | 'reviewed' | 'resolved'

export type ReportFinding = {
  id: string
  date: string                      // effective date, YYYY-MM-DD (see drift note in load-report.ts)
  shift: InspectionShift | null
  areaPost: string                  // post snapshot (submission-linked) or area label (missed_round)
  kind: FindingKind
  severity: FindingSeverity
  status: ReportFindingStatus
  title: string
}

// ── Raw row shapes (as selected by load-report.ts) ──────────────────────────

export type AnchoredFindingRaw = {
  id: string
  kind: FindingKind
  severity: FindingSeverity
  title: string
  status: ReportFindingStatus
  created_at: string
  inspection_submissions: { inspection_date: string; shift: InspectionShift; post_name_snapshot: string } | null
}

export type MissedFindingRaw = {
  id: string
  kind: FindingKind
  severity: FindingSeverity
  title: string
  status: ReportFindingStatus
  created_at: string
  details: Record<string, unknown> | null
}

/** PHT calendar date of a UTC instant (defensive fallback only). */
function phtDateOf(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Merge the two findings queries into report rows, date-ascending. The
 *  missed_round area label comes from the compliance cells (assignment_id →
 *  area) — no extra query. */
export function buildReportFindings(
  anchored: AnchoredFindingRaw[],
  missed: MissedFindingRaw[],
  cells: ComplianceCell[],
): ReportFinding[] {
  const areaByAssignment = new Map<string, string>()
  for (const c of cells) {
    if (!areaByAssignment.has(c.assignment_id)) {
      areaByAssignment.set(c.assignment_id, `${c.area_code} — ${c.area_name}`)
    }
  }
  const rows: ReportFinding[] = []
  for (const f of anchored) {
    const sub = f.inspection_submissions
    rows.push({
      id: f.id, kind: f.kind, severity: f.severity, status: f.status, title: f.title,
      date: sub?.inspection_date ?? phtDateOf(f.created_at),
      shift: sub?.shift ?? null,
      areaPost: sub?.post_name_snapshot ?? '—',
    })
  }
  for (const f of missed) {
    const d = f.details ?? {}
    const assignmentId = typeof d.assignment_id === 'string' ? d.assignment_id : null
    rows.push({
      id: f.id, kind: f.kind, severity: f.severity, status: f.status, title: f.title,
      date: typeof d.eff_date === 'string' ? d.eff_date : phtDateOf(f.created_at),
      shift: d.shift === 'DS' || d.shift === 'NS' ? d.shift : null,
      areaPost: (assignmentId ? areaByAssignment.get(assignmentId) : undefined) ?? '—',
    })
  }
  return rows.sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.severity.localeCompare(b.severity))
}

// ── Filters (internal variant) ──────────────────────────────────────────────

/** Same predicate as the on-screen CSV export (ComplianceClient.tsx): a plain
 *  employee id matches attribution; NO_DAR_KEY matches BOTH unattributed
 *  causes (no DAR, or DAR filed with the supervisory post unmanned). */
export function cellMatchesSupervisor(cell: ComplianceCell, supervisor: string): boolean {
  if (supervisor === NO_DAR_KEY) return !cell.dar_filed || !cell.supervisor_employee_id
  return cell.supervisor_employee_id === supervisor
}

/** Shift filter for the findings list; findings with unknown shift stay
 *  visible (safer to show than hide on an ops record). */
export function filterFindingsByShift(findings: ReportFinding[], shift: InspectionShift | null): ReportFinding[] {
  if (!shift) return findings
  return findings.filter((f) => f.shift === null || f.shift === shift)
}

// ── Findings summary (Client Report roll-up) ────────────────────────────────

export type FindingsSummary = {
  serious: number
  warning: number
  open: number
  top: ReportFinding[]      // unresolved only; most-serious first, then oldest first
  rest: number              // findings beyond `top` (incl. resolved)
}

export function buildFindingsSummary(findings: ReportFinding[], topN = 3): FindingsSummary {
  // Key findings showcase what still needs attention. The client layout has no
  // status column, so an already-resolved item would read as outstanding —
  // exclude resolved from `top` (counts still cover the whole period).
  const actionable = findings.filter((f) => f.status !== 'resolved')
  const ordered = [...actionable].sort((a, b) =>
    a.severity !== b.severity
      ? a.severity.localeCompare(b.severity) // 'serious' < 'warning' alphabetically
      : a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
  const top = ordered.slice(0, topN)
  return {
    serious: findings.filter((f) => f.severity === 'serious').length,
    warning: findings.filter((f) => f.severity === 'warning').length,
    open: findings.filter((f) => f.status === 'open').length,
    top,
    rest: Math.max(0, findings.length - top.length),
  }
}

// ── Matrix model ────────────────────────────────────────────────────────────

export type MatrixCellVM = {
  label: string             // 'filed/required' — over-filing shows raw (e.g. 5/4)
  band: ComplianceBand
  star: boolean             // '*' marker: no DAR / supervisory post unmanned
  future: boolean           // pending: not started and nothing filed (cellState)
  inProgress: boolean       // shift started, not ended: live count, neutral band, uncounted
  dimmed: boolean           // supervisor filter active and cell not attributable to them
}

export type MatrixRowVM = {
  areaCode: string
  areaName: string
  reqPerDay: number
  cells: (MatrixCellVM | null)[]   // aligned with MatrixModel.days; null = no RPC cell
}

export type MatrixModel = {
  days: string[]
  sections: { shift: InspectionShift; rows: MatrixRowVM[] }[]
}

/** Inclusive day list. Noon-anchored so the walk is immune to zone/DST. */
export function daysInRange(from: string, to: string): string[] {
  const days: string[] = []
  let ms = Date.parse(`${from}T12:00:00Z`)
  const end = Date.parse(`${to}T12:00:00Z`)
  while (ms <= end) {
    days.push(new Date(ms).toISOString().slice(0, 10))
    ms += 24 * 3600 * 1000
  }
  return days
}

export function buildMatrixModel(
  cells: ComplianceCell[],
  from: string,
  to: string,
  clock: DueClock,
  supervisorFilter: string | null,
): MatrixModel {
  const days = daysInRange(from, to)
  const sections: MatrixModel['sections'] = []
  for (const shift of ['DS', 'NS'] as const) {
    const rows = groupCellsByAssignment(cells.filter((c) => c.shift === shift)).map((row) => {
      const byDay = new Map(row.cells.map((c) => [c.day, c]))
      return {
        areaCode: row.areaCode,
        areaName: row.areaName,
        reqPerDay: row.cells.reduce((m, c) => Math.max(m, c.required), 0),
        cells: days.map((day) => {
          const c = byDay.get(day)
          if (!c) return null
          const state = cellState(c, clock.nowMs, clock.windows)
          return {
            label: formatCellCount(c.filed, c.required),
            // In-progress cells show the live count on the neutral band, never red/zero.
            band: state === 'in-progress' ? 'na' as const : complianceBand(c.filed, c.required),
            star: state === 'due' && c.required > 0 && (!c.dar_filed || !c.supervisor_employee_id),
            future: state === 'pending',
            inProgress: state === 'in-progress',
            dimmed: supervisorFilter !== null && !cellMatchesSupervisor(c, supervisorFilter),
          }
        }),
      }
    })
    if (rows.length > 0) sections.push({ shift, rows })
  }
  return { days, sections }
}

// ── Per-area rollups (Internal condensed table) ─────────────────────────────

export type AreaRollup = {
  areaCode: string
  areaName: string
  shift: InspectionShift
  days: number
  filed: number
  required: number
  /** Σ min(filed, required) per due cell: the numerator of pct. */
  credited: number
  zeroDays: number
  pct: number | null
}

/** Same credited math as aggregateTiles (min(filed, required) per cell), per
 *  assignment, over DUE cells (isCellDue). */
export function buildAreaRollups(cells: ComplianceCell[], clock: DueClock): AreaRollup[] {
  return groupCellsByAssignment(cells).map((row) => {
    const past = row.cells.filter((c) => isCellDue(c, clock.nowMs, clock.windows))
    let filed = 0, required = 0, credited = 0, zero = 0
    for (const c of past) {
      filed += c.filed
      required += c.required
      credited += Math.min(c.filed, c.required)
      if (c.required > 0 && c.filed === 0) zero += 1
    }
    return {
      areaCode: row.areaCode, areaName: row.areaName, shift: row.shift,
      days: past.length, filed, required, credited, zeroDays: zero,
      pct: required > 0 ? Math.round((credited / required) * 100) : null,
    }
  })
}

// ── Internal scorecards: split the Unattributed bucket ──────────────────────

export const UNMANNED_KEY = '__unmanned__'

/** buildScorecards, with the single Unattributed bucket split into its two
 *  real causes (labels match cellAttributionLabel): 'No DAR filed' vs
 *  'Post unmanned (DAR filed)'. People sort worst-first; buckets last. */
export function buildInternalScorecards(cells: ComplianceCell[], clock: DueClock): SupervisorScorecard[] {
  const attributed = buildScorecards(cells.filter((c) => c.supervisor_employee_id), clock)
  const buckets: { key: string; name: string; pick: (c: ComplianceCell) => boolean }[] = [
    { key: NO_DAR_KEY, name: 'No DAR filed', pick: (c) => !c.dar_filed },
    { key: UNMANNED_KEY, name: 'Post unmanned (DAR filed)', pick: (c) => c.dar_filed },
  ]
  const bucketCards: SupervisorScorecard[] = []
  for (const b of buckets) {
    const bCells = cells.filter((c) => !c.supervisor_employee_id && b.pick(c) && isCellDue(c, clock.nowMs, clock.windows))
    if (bCells.length === 0) continue
    let filed = 0, required = 0, credited = 0, zero = 0
    for (const c of bCells) {
      filed += c.filed
      required += c.required
      credited += Math.min(c.filed, c.required)
      if (c.required > 0 && c.filed === 0) zero += 1
    }
    bucketCards.push({
      employeeId: b.key, name: b.name, filed, required, credited,
      pct: required > 0 ? Math.round((credited / required) * 100) : null,
      areaDays: bCells.length, zeroDays: zero,
    })
  }
  return [...attributed, ...bucketCards]
}

// ── Labels ──────────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 'Jul 1–15, 2026' / 'Jun 28 – Jul 12, 2026' / 'Dec 29, 2026 – Jan 3, 2027'. */
export function formatPeriodLabel(from: string, to: string): string {
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  if (fy === ty && fm === tm) return `${MONTHS[fm - 1]} ${fd}–${td}, ${fy}`
  if (fy === ty) return `${MONTHS[fm - 1]} ${fd} – ${MONTHS[tm - 1]} ${td}, ${fy}`
  return `${MONTHS[fm - 1]} ${fd}, ${fy} – ${MONTHS[tm - 1]} ${td}, ${ty}`
}

export function shiftLabel(shift: InspectionShift): string {
  return shift === 'DS' ? 'Day Shift' : 'Night Shift'
}

/** Meta-strip label for the supervisor filter — resolved from the cells
 *  (no extra query). */
export function supervisorFilterLabel(supervisor: string | null, cells: ComplianceCell[]): string {
  if (!supervisor) return 'All'
  if (supervisor === NO_DAR_KEY) return 'Unattributed'
  return cells.find((c) => c.supervisor_employee_id === supervisor)?.supervisor_name ?? 'Unknown'
}

// ── Top-level model ─────────────────────────────────────────────────────────

export type ReportTiles = {
  overallPct: number | null
  totalFiled: number
  totalRequired: number
  totalCredited: number         // Σ min(filed, required): the numerator of overallPct
  zeroAreaDays: number
  serious: number
  warning: number
  openFindings: number | null   // internal only; null on client
  shiftLabel: string | null     // e.g. 'Night Shift' when the internal shift filter is set
}

export type ReportModel = {
  variant: 'client' | 'internal'
  detachmentName: string
  periodLabel: string
  targetPct: number
  tiles: ReportTiles
  matrix: MatrixModel
  scorecards: SupervisorScorecard[]
  areaRollups: AreaRollup[] | null            // internal only
  findingsSummary: FindingsSummary            // client key-findings roll-up
  findings: ReportFinding[]                   // internal full list ([] on client)
  findingsTruncated: boolean
  filters: { shiftLabel: string; supervisorLabel: string } | null   // internal only
}

export type ReportData = {
  detachment: { id: string; name: string }
  targetPct: number
  enabled: boolean
  cells: ComplianceCell[]
  /** The detachment's round windows — with the request clock they decide which cells are due. */
  windows: InspectionRoundWindow[]
  openFindings: number
  findings: ReportFinding[]
  findingsTruncated: boolean
}

export function buildReportModel(input: {
  variant: 'client' | 'internal'
  data: ReportData
  from: string
  to: string
  /** Request instant (route's single clock reading); data.windows give the shift ends. */
  nowMs: number
  shift: InspectionShift | null
  supervisor: string | null
}): ReportModel {
  const { variant, data, from, to } = input
  const clock: DueClock = { nowMs: input.nowMs, windows: data.windows }
  const internal = variant === 'internal'
  // Client Report always covers the full period; only the internal record
  // honours the on-screen filters (spec §1).
  const shift = internal ? input.shift : null
  const supervisor = internal ? input.supervisor : null
  const shiftCells = shift ? data.cells.filter((c) => c.shift === shift) : data.cells
  const findings = internal ? filterFindingsByShift(data.findings, shift) : data.findings
  const summary = buildFindingsSummary(findings)
  const tiles = aggregateTiles(shiftCells, clock)
  return {
    variant,
    detachmentName: data.detachment.name,
    periodLabel: formatPeriodLabel(from, to),
    targetPct: data.targetPct,
    tiles: {
      overallPct: tiles.overallPct,
      totalFiled: tiles.totalFiled,
      totalRequired: tiles.totalRequired,
      totalCredited: tiles.totalCredited,
      zeroAreaDays: tiles.zeroAreaDays,
      serious: summary.serious,
      warning: summary.warning,
      // With a shift filter active, count open findings in the filtered list so
      // the tile matches the printed findings table; unfiltered keeps exact
      // parity with the on-screen tile (and is immune to the findings cap).
      openFindings: internal
        ? (shift ? findings.filter((f) => f.status === 'open').length : data.openFindings)
        : null,
      shiftLabel: shift ? shiftLabel(shift) : null,
    },
    matrix: buildMatrixModel(shiftCells, from, to, clock, supervisor),
    scorecards: internal ? buildInternalScorecards(shiftCells, clock) : buildScorecards(data.cells, clock),
    areaRollups: internal ? buildAreaRollups(shiftCells, clock) : null,
    findingsSummary: summary,
    findings: internal ? findings : [],
    findingsTruncated: data.findingsTruncated,
    filters: internal
      ? { shiftLabel: shift ? shiftLabel(shift) : 'All', supervisorLabel: supervisorFilterLabel(supervisor, data.cells) }
      : null,
  }
}
