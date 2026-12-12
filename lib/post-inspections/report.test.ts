import { describe, expect, it } from 'vitest'
import type { ComplianceCell } from './compliance'
import { NO_DAR_KEY } from './compliance'
import {
  buildAreaRollups, buildFindingsSummary, buildInternalScorecards, buildMatrixModel,
  buildReportFindings, buildReportModel, cellMatchesSupervisor, daysInRange,
  filterFindingsByShift, formatPeriodLabel, supervisorFilterLabel, UNMANNED_KEY,
  type AnchoredFindingRaw, type MissedFindingRaw, type ReportFinding,
} from './report'

/** Clock at 06:00 PHT the morning after `day` (old date-only "day <= today" meaning). */
const through = (day: string) =>
  ({ nowMs: Date.parse(`${day}T06:00:00+08:00`) + 24 * 3600 * 1000, windows: [] })

const cell = (over: Partial<ComplianceCell> = {}): ComplianceCell => ({
  assignment_id: 'a1', supervisory_post_id: 'sp1', area_code: 'T1', area_name: 'Tower 1',
  shift: 'DS', day: '2026-07-01', filed: 4, required: 4,
  supervisor_employee_id: 'e1', supervisor_name: 'Santos, M.', dar_filed: true,
  ...over,
})

const finding = (over: Partial<ReportFinding> = {}): ReportFinding => ({
  id: 'f1', date: '2026-07-03', shift: 'DS', areaPost: 'P4 FDAS/CCTV',
  kind: 'equipment', severity: 'warning', status: 'open', title: 'Issue',
  ...over,
})

describe('daysInRange', () => {
  it('inclusive range', () => {
    expect(daysInRange('2026-07-01', '2026-07-03')).toEqual(['2026-07-01', '2026-07-02', '2026-07-03'])
  })
  it('single day', () => { expect(daysInRange('2026-07-09', '2026-07-09')).toEqual(['2026-07-09']) })
  it('crosses month end', () => {
    expect(daysInRange('2026-06-29', '2026-07-01')).toEqual(['2026-06-29', '2026-06-30', '2026-07-01'])
  })
})

describe('formatPeriodLabel', () => {
  it('same month', () => { expect(formatPeriodLabel('2026-07-01', '2026-07-15')).toBe('Jul 1–15, 2026') })
  it('cross month', () => { expect(formatPeriodLabel('2026-06-28', '2026-07-12')).toBe('Jun 28 – Jul 12, 2026') })
  it('cross year', () => { expect(formatPeriodLabel('2026-12-29', '2027-01-03')).toBe('Dec 29, 2026 – Jan 3, 2027') })
})

describe('cellMatchesSupervisor', () => {
  it('matches by employee id', () => {
    expect(cellMatchesSupervisor(cell(), 'e1')).toBe(true)
    expect(cellMatchesSupervisor(cell(), 'e2')).toBe(false)
  })
  it('NO_DAR_KEY keeps both unattributed causes', () => {
    expect(cellMatchesSupervisor(cell({ dar_filed: false, supervisor_employee_id: null }), NO_DAR_KEY)).toBe(true)
    expect(cellMatchesSupervisor(cell({ dar_filed: true, supervisor_employee_id: null }), NO_DAR_KEY)).toBe(true)
    expect(cellMatchesSupervisor(cell(), NO_DAR_KEY)).toBe(false)
  })
})

describe('buildMatrixModel', () => {
  const cells = [
    cell({ day: '2026-07-01', filed: 4, required: 4 }),
    cell({ day: '2026-07-02', filed: 0, required: 4, dar_filed: false, supervisor_employee_id: null, supervisor_name: null }),
    cell({ day: '2026-07-03', filed: 0 }), // not started yet at the clock below
    cell({ assignment_id: 'a2', area_code: 'T2', area_name: 'Tower 2', shift: 'NS', day: '2026-07-01', filed: 2, required: 3 }),
  ]
  // 05:59 PHT on 07-03: 07-02 DS has ended, 07-03 DS has not started.
  const early = { nowMs: through('2026-07-02').nowMs - 60_000, windows: [] }
  const m = buildMatrixModel(cells, '2026-07-01', '2026-07-03', early, null)
  it('emits all days and DS section before NS', () => {
    expect(m.days).toEqual(['2026-07-01', '2026-07-02', '2026-07-03'])
    expect(m.sections.map((s) => s.shift)).toEqual(['DS', 'NS'])
  })
  it('bands, star, future', () => {
    const ds = m.sections[0].rows[0]
    expect(ds.reqPerDay).toBe(4)
    expect(ds.cells[0]).toMatchObject({ label: '4/4', band: 'green', star: false, future: false, dimmed: false })
    expect(ds.cells[1]).toMatchObject({ label: '0/4', band: 'zero', star: true })
    expect(ds.cells[2]).toMatchObject({ future: true })
  })
  it('missing day → null cell; NS row has nulls where no RPC cell', () => {
    const ns = m.sections[1].rows[0]
    expect(ns.cells[0]).toMatchObject({ label: '2/3', band: 'amber' })
    expect(ns.cells[1]).toBeNull()
  })
  it('supervisor filter dims non-matching cells without dropping them', () => {
    const dimmed = buildMatrixModel(cells, '2026-07-01', '2026-07-03', through('2026-07-02'), NO_DAR_KEY)
    expect(dimmed.sections[0].rows[0].cells[0]).toMatchObject({ dimmed: true, label: '4/4' })
    expect(dimmed.sections[0].rows[0].cells[1]).toMatchObject({ dimmed: false })
  })
  it('empty cells → no sections', () => {
    expect(buildMatrixModel([], '2026-07-01', '2026-07-02', through('2026-07-02'), null).sections).toEqual([])
  })
})

describe('buildAreaRollups', () => {
  it('rolls up past days only, credits min(filed, required)', () => {
    const rollups = buildAreaRollups([
      cell({ day: '2026-07-01', filed: 5, required: 4 }),           // over-filing credits 4
      cell({ day: '2026-07-02', filed: 0, required: 4 }),
      cell({ day: '2026-07-03', filed: 4, required: 4 }),           // future → excluded
    ], through('2026-07-02'))
    expect(rollups).toHaveLength(1)
    expect(rollups[0]).toMatchObject({ areaCode: 'T1', days: 2, filed: 5, required: 8, zeroDays: 1, pct: 50 })
  })
  it('returns credited = Σ min(filed, required), so over-filing shows as filed > credited', () => {
    const [r] = buildAreaRollups([
      cell({ day: '2026-07-01', filed: 5, required: 4 }),
      cell({ day: '2026-07-02', filed: 0, required: 4 }),
    ], through('2026-07-02'))
    expect(r).toMatchObject({ filed: 5, credited: 4, required: 8, pct: 50 })
  })
})

describe('buildInternalScorecards', () => {
  it('splits Unattributed into No-DAR vs unmanned; omits empty buckets', () => {
    const cards = buildInternalScorecards([
      cell({ filed: 2, required: 4 }),
      cell({ day: '2026-07-02', dar_filed: false, supervisor_employee_id: null, supervisor_name: null, filed: 0 }),
      cell({ day: '2026-07-03', dar_filed: true, supervisor_employee_id: null, supervisor_name: null, filed: 0 }),
    ], through('2026-07-03'))
    expect(cards.map((c) => c.employeeId)).toEqual(['e1', NO_DAR_KEY, UNMANNED_KEY])
    expect(cards[1].name).toBe('No DAR filed')
    expect(cards[2].name).toBe('Post unmanned (DAR filed)')
    expect(cards[1].zeroDays).toBe(1)
  })
  it('no unattributed cells → people only', () => {
    expect(buildInternalScorecards([cell()], through('2026-07-01')).map((c) => c.employeeId)).toEqual(['e1'])
  })
})

describe('buildReportFindings', () => {
  const anchored: AnchoredFindingRaw[] = [{
    id: 'f1', kind: 'equipment', severity: 'serious', title: 'FDAS incomplete', status: 'open',
    created_at: '2026-07-07T03:00:00Z',
    inspection_submissions: { inspection_date: '2026-07-07', shift: 'NS', post_name_snapshot: 'P4 FDAS/CCTV' },
  }]
  const missed: MissedFindingRaw[] = [{
    id: 'f2', kind: 'missed_round', severity: 'warning', title: 'Behind on rounds', status: 'open',
    created_at: '2026-07-02T10:00:00Z',
    details: { eff_date: '2026-07-02', shift: 'DS', assignment_id: 'a1' },
  }]
  it('maps both sources; missed_round gets its area from cells; sorted by date', () => {
    const rows = buildReportFindings(anchored, missed, [cell()])
    expect(rows.map((r) => r.id)).toEqual(['f2', 'f1'])
    expect(rows[0]).toMatchObject({ date: '2026-07-02', shift: 'DS', areaPost: 'T1 — Tower 1' })
    expect(rows[1]).toMatchObject({ date: '2026-07-07', shift: 'NS', areaPost: 'P4 FDAS/CCTV' })
  })
  it('falls back to created_at as a PHT date and dash labels', () => {
    const rows = buildReportFindings([], [{ ...missed[0], details: null }], [])
    // 2026-07-02T10:00:00Z + 8h = 2026-07-02 PHT
    expect(rows[0]).toMatchObject({ date: '2026-07-02', shift: null, areaPost: '—' })
  })
})

describe('filterFindingsByShift + buildFindingsSummary', () => {
  const list = [
    finding({ id: 'w1', severity: 'warning', date: '2026-07-01' }),
    finding({ id: 's1', severity: 'serious', date: '2026-07-05', status: 'resolved' }),
    finding({ id: 's2', severity: 'serious', date: '2026-07-02' }),
    finding({ id: 'wn', severity: 'warning', shift: null }),
    finding({ id: 'w2', severity: 'warning', shift: 'NS' }),
  ]
  it('shift filter keeps matches and unknown-shift rows', () => {
    expect(filterFindingsByShift(list, 'DS').map((f) => f.id)).toEqual(['w1', 's1', 's2', 'wn'])
    expect(filterFindingsByShift(list, null)).toHaveLength(5)
  })
  it('summary: counts cover all; top is serious-first date-ordered and skips resolved', () => {
    const s = buildFindingsSummary(list)
    // s1 (resolved) stays in the serious/rest counts but never in top.
    expect(s).toMatchObject({ serious: 2, warning: 3, open: 4, rest: 2 })
    expect(s.top.map((f) => f.id)).toEqual(['s2', 'w1', 'wn'])
  })
  it('all findings resolved: empty top, counts intact', () => {
    const s = buildFindingsSummary([
      finding({ id: 'r1', status: 'resolved' }),
      finding({ id: 'r2', severity: 'serious', status: 'resolved' }),
    ])
    expect(s).toMatchObject({ serious: 1, warning: 1, open: 0, top: [], rest: 2 })
  })
  it('empty input', () => {
    expect(buildFindingsSummary([])).toMatchObject({ serious: 0, warning: 0, open: 0, top: [], rest: 0 })
  })
})

describe('supervisorFilterLabel', () => {
  it('All / name / Unattributed / Unknown', () => {
    expect(supervisorFilterLabel(null, [cell()])).toBe('All')
    expect(supervisorFilterLabel('e1', [cell()])).toBe('Santos, M.')
    expect(supervisorFilterLabel(NO_DAR_KEY, [])).toBe('Unattributed')
    expect(supervisorFilterLabel('ghost', [cell()])).toBe('Unknown')
  })
})

describe('buildReportModel', () => {
  const data = {
    detachment: { id: 'd1', name: 'Ayala North Exchange' },
    targetPct: 85, enabled: true, windows: [],
    cells: [
      cell({ filed: 4, required: 4 }),
      cell({ assignment_id: 'a2', area_code: 'T2', area_name: 'Tower 2', shift: 'NS', filed: 1, required: 3 }),
    ],
    openFindings: 2,
    findings: [finding({ shift: 'DS' }), finding({ id: 'f9', shift: 'NS', severity: 'serious' })],
    findingsTruncated: false,
  }
  it('client: full period, filters ignored, no open-findings tile, no full list', () => {
    const m = buildReportModel({ variant: 'client', data, from: '2026-07-01', to: '2026-07-01', nowMs: through('2026-07-09').nowMs, shift: 'NS', supervisor: 'e1' })
    expect(m.matrix.sections).toHaveLength(2)
    expect(m.tiles).toMatchObject({ totalFiled: 5, totalRequired: 7, serious: 1, warning: 1, openFindings: null, shiftLabel: null })
    expect(m.findings).toEqual([])
    expect(m.filters).toBeNull()
    expect(m.areaRollups).toBeNull()
    expect(m.scorecards.map((c) => c.employeeId)).toEqual(['e1'])
  })
  it('tiles carry the credited total (over-filing does not inflate it) and scorecards carry credited', () => {
    const over = { ...data, cells: [cell({ filed: 6, required: 4 }), data.cells[1]] }
    const m = buildReportModel({ variant: 'client', data: over, from: '2026-07-01', to: '2026-07-01', nowMs: through('2026-07-09').nowMs, shift: null, supervisor: null })
    expect(m.tiles).toMatchObject({ totalFiled: 7, totalRequired: 7, totalCredited: 5 })
    expect(m.scorecards.reduce((n, c) => n + c.credited, 0)).toBe(5)
  })
  it('internal: shift scopes tiles/matrix/scorecards/rollups/findings; supervisor label surfaces', () => {
    const m = buildReportModel({ variant: 'internal', data, from: '2026-07-01', to: '2026-07-01', nowMs: through('2026-07-09').nowMs, shift: 'NS', supervisor: NO_DAR_KEY })
    expect(m.matrix.sections.map((s) => s.shift)).toEqual(['NS'])
    // openFindings is shift-scoped when a shift filter is active: only f9 (NS, open)
    // counts — NOT the on-screen tile's 2.
    expect(m.tiles).toMatchObject({ totalFiled: 1, totalRequired: 3, serious: 1, warning: 0, openFindings: 1, shiftLabel: 'Night Shift' })
    expect(m.findings.map((f) => f.id)).toEqual(['f9'])
    expect(m.filters).toEqual({ shiftLabel: 'Night Shift', supervisorLabel: 'Unattributed' })
    expect(m.areaRollups).toHaveLength(1)
  })
  it('internal without a shift filter: openFindings keeps on-screen tile parity', () => {
    const m = buildReportModel({ variant: 'internal', data, from: '2026-07-01', to: '2026-07-01', nowMs: through('2026-07-09').nowMs, shift: null, supervisor: null })
    expect(m.tiles.openFindings).toBe(2)
  })
})

describe('report builders — due gate', () => {
  const D = '2026-07-10'
  const clock = (hm: string) => ({ nowMs: Date.parse(`${D}T${hm}:00+08:00`), windows: [] })
  const cells = [
    cell({ day: '2026-07-09', filed: 4, required: 4 }),
    cell({ day: D, filed: 0, required: 4 }),                                              // today DS
    cell({ assignment_id: 'a2', shift: 'NS', day: D, filed: 0, required: 4 }),            // today NS
  ]
  it('matrix: a started DS is in progress (live count, neutral band); an unstarted NS is pending', () => {
    const m = buildMatrixModel(cells, '2026-07-09', D, clock('10:00'), null)
    const ds = m.sections[0].rows[0].cells
    const ns = m.sections[1].rows[0].cells
    expect(ds[1]).toMatchObject({ label: '0/4', band: 'na', inProgress: true, future: false, star: false })
    expect(ns[1]).toMatchObject({ future: true, inProgress: false, star: false })
    const later = buildMatrixModel(cells, '2026-07-09', D, clock('18:30'), null)
    expect(later.sections[0].rows[0].cells[1]).toMatchObject({ band: 'zero', inProgress: false, future: false })
    expect(later.sections[1].rows[0].cells[1]).toMatchObject({ inProgress: true, future: false })
  })
  it('matrix: today DS at 12:00 with 2 filings shows 2/4, in progress, not future', () => {
    const m = buildMatrixModel([cell({ day: D, filed: 2, required: 4 })], D, D, clock('12:00'), null)
    expect(m.sections[0].rows[0].cells[0]).toMatchObject({ label: '2/4', band: 'na', inProgress: true, future: false })
  })
  it('matrix: today NS at 10:00 with 0 filed is pending, shown as a dot', () => {
    const m = buildMatrixModel([cell({ shift: 'NS', day: D, filed: 0, required: 4 })], D, D, clock('10:00'), null)
    expect(m.sections[0].rows[0].cells[0]).toMatchObject({ future: true, inProgress: false })
  })
  it('area rollups and internal scorecards skip not-yet-due cells', () => {
    // 10:00: today DS is in progress -> excluded from rollups, like pending.
    expect(buildAreaRollups(cells, clock('10:00'))[0]).toMatchObject({ days: 1, zeroDays: 0 })
    expect(buildAreaRollups(cells, clock('18:30'))[0]).toMatchObject({ days: 2, zeroDays: 1 })
    const bucket = (hm: string) => buildInternalScorecards(
      [cell({ day: D, dar_filed: false, supervisor_employee_id: null, supervisor_name: null, filed: 0 })], clock(hm))
    expect(bucket('10:00')).toEqual([])
    expect(bucket('18:30')[0].zeroDays).toBe(1)
  })
})
