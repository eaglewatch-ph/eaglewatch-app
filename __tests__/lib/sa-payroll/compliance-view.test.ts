// buildComplianceView: pure composition of the shared inputs + the open-duty backlog into the Compliance page's view.
import { describe, it, expect } from 'vitest'
import { saWindows, TODAY } from './helpers/sa-windows'
import { computeObligations, computeComplianceRows, type DmcEvidence } from '@/lib/sa-payroll/obligations'
import { candidateCells, buildBacklog } from '@/lib/sa-payroll/open-duty-backlog'
import type { OpenDutyScan, CellScan, ScannedOpenDuty } from '@/lib/sa-payroll/open-duty-scan'
import type { ComplianceInputs } from '@/lib/sa-payroll/compliance-inputs'
import { cellKeyOf } from '@/lib/sa-payroll/open-duty-shared'
import { buildComplianceView, lastSoundoffDaysBySa, type ComplianceParams } from '@/lib/sa-payroll/compliance-view'

const [P0, P1, P2] = saWindows(3)                       // P0 = current (Aug 16-31), P1 = Aug 1-15, P2 = Jul 16-31
const ROSTER = [
  { id: 'sa-a', full_name: 'Ana', user_id: null, permanentOut: false },
  { id: 'sa-b', full_name: 'Ben', user_id: null, permanentOut: false },
  { id: 'sa-c', full_name: 'Cara', user_id: null, permanentOut: false },
]
const dmc = (sa: string, p: { start_date: string; end_date: string }, review_status: string, submitted: boolean): DmcEvidence => ({
  id: `dmc-${sa}-${p.start_date}`, sa_id: sa, period_start: p.start_date, period_end: p.end_date, review_status, submitted_at: submitted ? '2026-08-01T00:00:00Z' : null,
})
function inputsOf(over: { dmcs?: DmcEvidence[]; first?: Record<string, string | null>; roster?: typeof ROSTER } = {}): ComplianceInputs {
  const roster = over.roster ?? ROSTER
  const cells = computeObligations({
    saIds: roster.map((r) => r.id), periods: [P0, P1, P2], dmcs: over.dmcs ?? [], firstActivityBySa: over.first ?? {}, today: TODAY,
  })
  return { roster, allPeriods: [P0, P1, P2], periods: [P1, P2], currentPeriod: P0, cells, dmcRows: [] } as unknown as ComplianceInputs
}
const duty = (id: string): ScannedOpenDuty => ({ id, kind: 'unpaired_start', at: '2026-08-10T02:00:00Z', workDate: '2026-08-10' })
const cellScan = (ids: string[], onDutyNow = false): CellScan => ({
  openDutyCount: ids.length, openDuties: ids.map(duty), onDutyNow: onDutyNow ? duty('now-1') : null,
})
const scanOf = (cells: Record<string, CellScan>): OpenDutyScan => ({ status: 'ok', cells: new Map(Object.entries(cells)) })
const key = (sa: string, p: { start_date: string }) => cellKeyOf(sa, p.start_date)
const PARAMS: ComplianceParams = { windowSize: 6, gapsOnly: false, openOnly: false }
const view = (inputs: ComplianceInputs, scan: OpenDutyScan, params: Partial<ComplianceParams> = {}) =>
  buildComplianceView({ inputs, backlog: buildBacklog({ candidates: candidateCells(inputs.cells), scan }), params: { ...PARAMS, ...params } })

/** every owed cell of every SA scanned clean (0 duties) unless overridden */
function cleanScan(inputs: ComplianceInputs, over: Record<string, CellScan> = {}): OpenDutyScan {
  const cells: Record<string, CellScan> = {}
  for (const c of candidateCells(inputs.cells)) cells[key(c.saId, c.period)] = cellScan([])
  return scanOf({ ...cells, ...over })
}

describe('buildComplianceView', () => {
  it('1. badges exist ONLY for displayed owed non-pre-data cells (submitted / approved / pre-data / current carry none)', () => {
    const inputs = inputsOf({
      dmcs: [dmc('sa-c', P1, 'pending', true), dmc('sa-c', P2, 'approved', true)],
      first: { 'sa-a': '2026-08-05' },                  // P2 (ends Jul 31) is pre-data for sa-a
    })
    const v = view(inputs, cleanScan(inputs))
    expect(Object.keys(v.badges).sort()).toEqual([
      key('sa-a', P1), key('sa-b', P1), key('sa-b', P2),
    ].sort())
  })

  it('2. openOnly keeps an SA with a blocking cell, hides one whose cells are all ok/0, KEEPS one with an unknown cell', () => {
    const inputs = inputsOf()
    const full = cleanScan(inputs, { [key('sa-a', P1)]: cellScan(['so-1']) })
    full.status === 'ok' && full.cells.delete(key('sa-c', P1))             // sa-c: one cell the scan did not return -> unknown
    const v = view(inputs, full, { openOnly: true })
    expect(v.rows.map((r) => r.saId)).toEqual(['sa-a', 'sa-c'])            // sa-b (all ok / 0) is hidden
    expect(v.badges[key('sa-c', P1)]).toEqual({ state: 'unknown' })
  })

  it('3. scan unavailable: every owed cell is unknown, openSoundoffs is null (not 0), openOnly does not hide anyone', () => {
    const inputs = inputsOf({ dmcs: [dmc('sa-c', P1, 'pending', true), dmc('sa-c', P2, 'approved', true)] })
    const v = view(inputs, { status: 'unavailable' }, { openOnly: true })
    expect(Object.values(v.badges).every((b) => b.state === 'unknown')).toBe(true)
    expect(Object.keys(v.badges)).toHaveLength(4)                          // sa-a, sa-b x P1, P2
    expect(v.openSummary).toEqual({ available: false, openSoundoffs: null, blockedPeriods: null, currentPeriodOpen: 0 })
    expect(v.rows.map((r) => r.saId).sort()).toEqual(['sa-a', 'sa-b', 'sa-c'])   // sa-c (fully compliant) still listed
  })

  it('4. on-duty-now only: badge {ok, 0, onDutyNow}; not counted; openOnly hides that SA', () => {
    const inputs = inputsOf({ roster: [ROSTER[0], ROSTER[1]] })
    const scan = cleanScan(inputs, { [key('sa-a', P1)]: cellScan([], true) })
    const v = view(inputs, scan)
    expect(v.badges[key('sa-a', P1)]).toEqual({ state: 'ok', openDutyCount: 0, onDutyNow: true })
    expect(v.openSummary).toMatchObject({ openSoundoffs: 0, blockedPeriods: 0 })
    expect(view(inputs, scan, { openOnly: true }).rows).toEqual([])
  })

  it('5. current-period blocking duties are NOT in openSoundoffs / blockedPeriods but ARE in currentPeriodOpen', () => {
    const inputs = inputsOf({ roster: [ROSTER[0]] })
    const v = view(inputs, cleanScan(inputs, { [key('sa-a', P0)]: cellScan(['cur-1', 'cur-2']), [key('sa-a', P1)]: cellScan(['so-1']) }))
    expect(v.openSummary).toEqual({ available: true, openSoundoffs: 1, blockedPeriods: 1, currentPeriodOpen: 2 })
    expect(v.badges[key('sa-a', P0)]).toBeUndefined()                      // the current period is not displayed
  })

  it('6. a sound-off in two displayed cells counts once in openSoundoffs, but both cells count in blockedPeriods', () => {
    const inputs = inputsOf({ roster: [ROSTER[0]] })
    const v = view(inputs, cleanScan(inputs, { [key('sa-a', P1)]: cellScan(['shared']), [key('sa-a', P2)]: cellScan(['shared']) }))
    expect(v.openSummary).toMatchObject({ openSoundoffs: 1, blockedPeriods: 2 })
  })

  it('7. golden: ordering and summary are exactly the pre-PR page maths for the same inputs', () => {
    const inputs = inputsOf({
      dmcs: [dmc('sa-b', P1, 'pending', true), dmc('sa-c', P1, 'approved', true), dmc('sa-c', P2, 'approved', true)],
    })
    const v = view(inputs, cleanScan(inputs))
    // reference: the page's inline code before this PR (displayed cells only)
    const shown = inputs.cells.filter((c) => inputs.periods.some((p) => p.start_date === c.period.start_date))
    const rows = computeComplianceRows(shown, ROSTER.map((r) => r.id))
    const nameById = new Map(ROSTER.map((r) => [r.id, r.full_name]))
    const ordered = [...rows].sort((a, b) =>
      b.owedCount - a.owedCount || (a.oldestOwedStart ?? '9999').localeCompare(b.oldestOwedStart ?? '9999') ||
      (nameById.get(a.saId) ?? '').localeCompare(nameById.get(b.saId) ?? ''))
    expect(v.rows).toEqual(ordered)
    expect(v.rows.map((r) => r.saId)).toEqual(['sa-a', 'sa-b', 'sa-c'])
    const elapsed = rows.reduce((n, r) => n + r.elapsedCount, 0), submitted = rows.reduce((n, r) => n + r.submittedCount, 0)
    expect(v.summary).toEqual({
      saCount: 3, sasWithGaps: 2, totalElapsedCells: elapsed, totalSubmitted: submitted,
      totalOverdue: rows.reduce((n, r) => n + r.overdueCount, 0), totalPreData: 0, rate: Math.round((submitted / elapsed) * 100),
    })
    expect(v.summary.rate).toBe(50)
  })

  it('gapsOnly still filters, and the summary stays the whole-roster summary', () => {
    const inputs = inputsOf({ dmcs: [dmc('sa-c', P1, 'approved', true), dmc('sa-c', P2, 'approved', true)] })
    const v = view(inputs, cleanScan(inputs), { gapsOnly: true })
    expect(v.rows.map((r) => r.saId)).toEqual(['sa-a', 'sa-b'])
    expect(v.summary.saCount).toBe(3)
  })

  it('rate is null when nothing is countable', () => {
    const inputs = inputsOf({ first: { 'sa-a': '2027-01-01', 'sa-b': '2027-01-01', 'sa-c': '2027-01-01' } })
    expect(view(inputs, cleanScan(inputs)).summary).toMatchObject({ rate: null, totalElapsedCells: 0 })
  })
})

describe('lastSoundoffDaysBySa', () => {
  it('whole PHT days since the last sound-off; null = never filed; a failed read = unknown for everyone', () => {
    expect(lastSoundoffDaysBySa(['a', 'b', 'c'], { ok: true, dates: { a: '2026-08-08', b: null, c: '2026-08-20' } }, '2026-08-20'))
      .toEqual({ a: 12, b: null, c: 0 })
    expect(lastSoundoffDaysBySa(['a', 'b'], { ok: false }, '2026-08-20')).toEqual({ a: 'unknown', b: 'unknown' })
  })
  it('an SA absent from a successful read is unknown, not "never"', () => {
    expect(lastSoundoffDaysBySa(['a', 'z'], { ok: true, dates: { a: '2026-08-19' } }, '2026-08-20')).toEqual({ a: 1, z: 'unknown' })
  })
})
