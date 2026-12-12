import { describe, it, expect } from 'vitest'
import { buildHealthCells, type HealthCellsInput } from '@/lib/detachment-health/glance-cells'

const base: HealthCellsInput = {
  detachmentId: 'd1', hasTimeData: true, presentToday: 8, authorizedTotal: 10, presentOverAuthPct: 80,
  soundoffPct: 95, confirmPct: 70, manhourDeltaHrs: -3.5, temporaryLabel: null, openGRsCount: 2,
  statuses: { present: 'amber', manhour: 'ok', openGRs: 'ok' },
  arrivalOverdueToday: null, arrivalCompliance: null,
}
const keys = (i: HealthCellsInput) => buildHealthCells(i).cells.map((c) => c.key)

describe('buildHealthCells', () => {
  it('shows every time-record KPI when the site has DTR history', () => {
    expect(keys(base)).toEqual(['present', 'soundoff', 'dtr-confirm', 'manhour', 'open-grs'])
    const r = buildHealthCells(base)
    expect(r.timeRecordsHidden).toBe(false)
    expect(r.cells[0]).toMatchObject({ value: '8/10', sub: '80% fill', status: 'amber', href: '#fill-rate' })
    expect(r.cells[3]).toMatchObject({ value: '-3.5h', sub: 'this period' })
  })
  it('drops the time-record KPIs (not "No data" tiles) when DTR is not enrolled, and says so', () => {
    const r = buildHealthCells({ ...base, hasTimeData: false })
    expect(r.cells.map((c) => c.key)).toEqual(['open-grs'])
    expect(r.timeRecordsHidden).toBe(true)
  })
  it('drops sound-off when there is no figure, keeps the rest', () => {
    expect(keys({ ...base, soundoffPct: null })).toEqual(['present', 'dtr-confirm', 'manhour', 'open-grs'])
  })
  it('keeps the "none required today" explanation for a temporary reduction to zero', () => {
    const r = buildHealthCells({ ...base, presentOverAuthPct: null, authorizedTotal: 0, presentToday: 0 })
    expect(r.cells[0].sub).toBe('none required today (temporary reduction)')
  })
  it('appends the augmentation label to the manhour cell', () => {
    const c = buildHealthCells({ ...base, temporaryLabel: '+2.0h augmentation' }).cells.find((x) => x.key === 'manhour')!
    expect(c.sub).toBe('+2.0h augmentation')
  })
  it('adds arrival cells independently, with the existing thresholds', () => {
    const r = buildHealthCells({ ...base, arrivalOverdueToday: 3, arrivalCompliance: { missedPct: 12, chronicGuardCount: 1 } })
    const a = r.cells.find((c) => c.key === 'arrival-overdue')!
    const b = r.cells.find((c) => c.key === 'arrival-compliance')!
    expect(a).toMatchObject({ value: '3', sub: 'today', status: 'red' })
    expect(b).toMatchObject({ value: '12% missed', sub: '1 chronic', status: 'amber' })
    expect(keys({ ...base, arrivalOverdueToday: 0 })).toContain('arrival-overdue')
    expect(keys(base)).not.toContain('arrival-overdue')
  })
  it('arrival cells survive when time records are hidden (independent operational signal)', () => {
    expect(keys({ ...base, hasTimeData: false, arrivalOverdueToday: 0 })).toEqual(['open-grs', 'arrival-overdue'])
  })
})
