import { describe, it, expect } from 'vitest'
import { buildDriftReport } from '@/lib/dmc/drift'
import { aggregateDmc } from '@/lib/dmc/generate'
import { toLineItems } from '@/lib/dmc/line-items'
import type { DriftSnapshotRow } from '@/lib/dmc/drift'
import type { DmcAggregate, DmcEntry, DmcGuardRow, DmcShift } from '@/lib/dmc/types'

function makeGuardRow(overrides: Partial<DmcGuardRow> & { guardId: string }): DmcGuardRow {
  return {
    guardCode: 'EWI-001',
    last: 'Reyes',
    first: 'Juan',
    mi: 'D',
    shift: 'DS',
    byDate: {},
    reg: 0,
    ot: 0,
    total: 0,
    ...overrides,
  }
}

function makeAggregate(guards: DmcGuardRow[]): DmcAggregate {
  return { guards, beyond: [], dailyTotals: {}, recordedShifts: {} }
}

function snap(overrides: Partial<DriftSnapshotRow> & { guard_id: string }): DriftSnapshotRow {
  return {
    by_date: {},
    total: 0,
    guard_code: 'EWI-001',
    last_name: 'Reyes',
    first_name: 'Juan',
    mi: 'D',
    shift: 'DS',
    ...overrides,
  }
}

describe('buildDriftReport', () => {
  it('reports no drift and matching totals when the snapshot still holds', () => {
    const report = buildDriftReport(
      [snap({ guard_id: 'g1', by_date: { '2026-05-01': 8, '2026-05-02': null }, total: 8 })],
      makeAggregate([
        makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8, '2026-05-02': null }, total: 8 }),
      ]),
    )
    expect(report.hasDrift).toBe(false)
    expect(report.rows).toEqual([])
    expect(report.snapshotTotal).toBe(8)
    expect(report.currentTotal).toBe(8)
    expect(report.totalDelta).toBe(0)
  })

  it('reports a changed guard with the per-date cells that moved', () => {
    const report = buildDriftReport(
      [snap({ guard_id: 'g1', by_date: { '2026-05-01': 8, '2026-05-02': 8 }, total: 16 })],
      makeAggregate([
        makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 12, '2026-05-02': 8 }, total: 20 }),
      ]),
    )
    expect(report.hasDrift).toBe(true)
    expect(report.rows).toHaveLength(1)
    const [row] = report.rows
    expect(row.kind).toBe('changed')
    expect(row.name).toBe('Reyes, Juan D.')
    expect(row.beforeTotal).toBe(16)
    expect(row.afterTotal).toBe(20)
    expect(row.delta).toBe(4)
    // Only the cell that actually moved is listed.
    expect(row.dates).toEqual([{ date: '2026-05-01', before: 8, after: 12 }])
    expect(report.totalDelta).toBe(4)
  })

  it('reports an added guard with a null before-total and every worked date', () => {
    const report = buildDriftReport(
      [],
      makeAggregate([
        makeGuardRow({
          guardId: 'g2',
          guardCode: 'EWI-002',
          last: 'Santos',
          first: 'Maria',
          mi: '',
          byDate: { '2026-05-01': 8, '2026-05-02': null },
          total: 8,
        }),
      ]),
    )
    expect(report.rows).toHaveLength(1)
    const [row] = report.rows
    expect(row.kind).toBe('added')
    expect(row.name).toBe('Santos, Maria')
    expect(row.beforeTotal).toBeNull()
    expect(row.afterTotal).toBe(8)
    expect(row.delta).toBe(8)
    // The scheduled day-off is not a "change" worth listing on a new guard.
    expect(row.dates).toEqual([{ date: '2026-05-01', before: null, after: 8 }])
  })

  it('reports a removed guard as a negative delta and keeps its identity from the snapshot', () => {
    const report = buildDriftReport(
      [snap({
        guard_id: 'g9',
        guard_code: 'EWI-009',
        last_name: 'Cruz',
        first_name: 'Pedro',
        mi: 'A',
        by_date: { '2026-05-01': 8 },
        total: 8,
      })],
      makeAggregate([]),
    )
    expect(report.rows).toHaveLength(1)
    const [row] = report.rows
    expect(row.kind).toBe('removed')
    expect(row.guardCode).toBe('EWI-009')
    expect(row.name).toBe('Cruz, Pedro A.')
    expect(row.beforeTotal).toBe(8)
    expect(row.afterTotal).toBeNull()
    expect(row.delta).toBe(-8)
    expect(report.totalDelta).toBe(-8)
  })

  it('treats a day-off (null) and worked hours as different, in both directions', () => {
    const report = buildDriftReport(
      [snap({ guard_id: 'g1', by_date: { '2026-05-01': null, '2026-05-02': 8 }, total: 8 })],
      makeAggregate([
        makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8, '2026-05-02': null }, total: 8 }),
      ]),
    )
    expect(report.rows[0].dates).toEqual([
      { date: '2026-05-01', before: null, after: 8 },
      { date: '2026-05-02', before: 8, after: null },
    ])
    // Totals are unchanged even though two cells moved — drift is still real.
    expect(report.totalDelta).toBe(0)
    expect(report.hasDrift).toBe(true)
  })

  it('does not report drift for float noise below a hundredth of an hour', () => {
    const report = buildDriftReport(
      [snap({ guard_id: 'g1', by_date: { '2026-05-01': 8 }, total: 8 })],
      makeAggregate([
        makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8.0000001 }, total: 8.0000001 }),
      ]),
    )
    expect(report.hasDrift).toBe(false)
  })

  it('coerces numeric columns that arrive from Postgres as strings', () => {
    const report = buildDriftReport(
      // PostgREST can hand back `numeric` as a string depending on the column.
      [snap({ guard_id: 'g1', by_date: { '2026-05-01': '8' as unknown as number }, total: '8' as unknown as number })],
      makeAggregate([
        makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8 }, total: 8 }),
      ]),
    )
    expect(report.hasDrift).toBe(false)
    expect(report.snapshotTotal).toBe(8)
  })

  it('flags a stored total that disagrees with matching per-date cells', () => {
    // inSync stays true (no cell moved) but the row is still surfaced — an
    // aggregation bug is worth seeing, and hasDrift is the wider signal.
    const report = buildDriftReport(
      [snap({ guard_id: 'g1', by_date: { '2026-05-01': 8 }, total: 999 })],
      makeAggregate([makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8 }, total: 8 })]),
    )
    expect(report.inSync).toBe(true)
    expect(report.hasDrift).toBe(true)
    expect(report.rows[0].kind).toBe('changed')
    expect(report.rows[0].dates).toEqual([])
  })

  it('orders changed/removed rows by the snapshot then appends added guards', () => {
    const report = buildDriftReport(
      [
        snap({ guard_id: 'g1', last_name: 'Abrenko', by_date: { '2026-05-01': 8 }, total: 8 }),
        snap({ guard_id: 'g2', last_name: 'Bautista', by_date: { '2026-05-01': 8 }, total: 8 }),
      ],
      makeAggregate([
        makeGuardRow({ guardId: 'g1', last: 'Abrenko', byDate: { '2026-05-01': 12 }, total: 12 }),
        makeGuardRow({ guardId: 'g3', last: 'Zelvano', byDate: { '2026-05-01': 8 }, total: 8 }),
      ]),
    )
    expect(report.rows.map((r) => [r.guardId, r.kind])).toEqual([
      ['g1', 'changed'],
      ['g2', 'removed'],
      ['g3', 'added'],
    ])
  })
})

describe('buildDriftReport — a guard who worked both shifts', () => {
  const row = (work_date: string, shift: string) => ({
    guard_id: 'g1', detachment_id: 'd1', work_date, shift, hours_rendered: 12, hours_worked: 12, status: 'present', is_extension: false,
    employees: { guard_code: 'EWI-001', first_name: 'Juan', middle_name: 'D', last_name: 'Reyes', shift: 'DS' },
  })

  it('is not reported as changed when the hours did not move, whatever shift the saved line says', () => {
    const current = aggregateDmc([row('2026-05-01', 'DS'), row('2026-05-02', 'NS')], ['2026-05-01', '2026-05-02'])
    const saved = JSON.parse(JSON.stringify(toLineItems('doc', current.guards))) as DriftSnapshotRow[]
    expect(buildDriftReport(saved, current).hasDrift).toBe(false)
    // A line saved before DS/NS existed carries the first row's shift only.
    expect(buildDriftReport(saved.map((r) => ({ ...r, shift: 'DS' })), current).hasDrift).toBe(false)
  })
})

// The chart prints Day and Night sections, so a frozen copy keeps a moved date under the old shift.
describe('buildDriftReport — a date moved between day and night with the same hours', () => {
  const agg = (shift: DmcShift | null, profile: DmcShift | null = null) => aggregateDmc([{
    guard_id: 'g1', detachment_id: 'd1', work_date: '2026-05-01', hours_rendered: 12, hours_worked: 12,
    status: 'present', is_extension: false, shift,
    employees: { guard_code: 'EWI-001', first_name: 'Juan', middle_name: 'D', last_name: 'Reyes', shift: profile },
  } satisfies DmcEntry], ['2026-05-01'])
  const frozen = (shift: DmcShift | null, profile: DmcShift | null = null) => {
    const [g] = agg(shift, profile).guards
    return [snap({ guard_id: 'g1', by_date: g.byDate, total: g.total, shift_by_date: g.shiftByDate })]
  }

  it('reports the date, with the shift before and after', () => {
    const report = buildDriftReport(frozen('DS'), agg('NS'))
    expect([report.inSync, report.hasDrift, report.changedGuardDays, report.totalDelta]).toEqual([false, true, 1, 0])
    expect(report.rows.map((r) => [r.kind, r.dates])).toEqual([
      ['changed', [{ date: '2026-05-01', before: 12, after: 12, beforeShift: 'DS', afterShift: 'NS' }]],
    ])
  })

  // Each of these would mark an already-signed chart as drifted when nothing is known to have moved.
  it('is silent for a chart saved without per-date shifts', () => {
    const lineItemOnly = frozen('DS').map(({ shift_by_date: _omit, ...row }) => row)
    const report = buildDriftReport(lineItemOnly, agg('NS'))
    // shiftsCompared false keeps the drawer from saying the whole duty is unchanged.
    expect([report.hasDrift, report.shiftsCompared]).toEqual([false, false])
    expect(buildDriftReport(frozen('DS'), agg('DS')).shiftsCompared).toBe(true)
  })

  it.each([[null, 'NS'], ['DS', null]] as const)('is silent when a shift is not recorded (%s -> %s)', (before, after) => {
    expect(buildDriftReport(frozen(before), agg(after)).hasDrift).toBe(false)
  })

  // A guard moved to night duty changes the profile, not the old duty row: the signed chart must not be flagged.
  it('is silent when only the profile shift changed under a duty row with no shift of its own', () => {
    expect(buildDriftReport(frozen(null, 'DS'), agg(null, 'NS')).hasDrift).toBe(false)
  })
})
