import { describe, it, expect } from 'vitest'
import { rollUpByClient, deriveOnDutyNoRounds, type RollupDetachment, type ComplianceCellWithDet } from './rollup'

function det(over: Partial<RollupDetachment> = {}): RollupDetachment {
  return {
    detachmentId: 'd1', detachmentName: 'Site 1', clientId: 'c1', clientName: 'Client One',
    filed: 0, required: 0, pct: null, band: 'na', openFindings: 0,
    lastFiledDay: null, everFiled: false, ...over,
  }
}

describe('rollUpByClient', () => {
  it('sums credited filed and required — it never averages percentages', () => {
    // 4/4 = 100% and 0/96 = 0%. The client is 4/100 = 4%, NOT the 50% mean.
    const out = rollUpByClient([
      det({ detachmentId: 'a', filed: 4, required: 4, pct: 100, everFiled: true }),
      det({ detachmentId: 'b', filed: 0, required: 96, pct: 0 }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].filed).toBe(4)
    expect(out[0].required).toBe(100)
    expect(out[0].pct).toBe(4)
  })

  it('buckets null-client detachments under a single (Unassigned) group', () => {
    const out = rollUpByClient([
      det({ detachmentId: 'a', clientId: null, clientName: '' }),
      det({ detachmentId: 'b', clientId: null, clientName: '' }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].clientId).toBeNull()
    expect(out[0].clientName).toBe('(Unassigned)')
    expect(out[0].siteCount).toBe(2)
  })

  it('sorts (Unassigned) last even when it is the worst', () => {
    const out = rollUpByClient([
      det({ detachmentId: 'a', clientId: null, clientName: '', filed: 0, required: 10 }),
      det({ detachmentId: 'b', clientId: 'c1', clientName: 'Client One', filed: 5, required: 10 }),
    ])
    expect(out.map((c) => c.clientName)).toEqual(['Client One', '(Unassigned)'])
  })

  it('counts sites and filing sites separately', () => {
    const out = rollUpByClient([
      det({ detachmentId: 'a', everFiled: true }),
      det({ detachmentId: 'b', everFiled: false }),
    ])
    expect(out[0].siteCount).toBe(2)
    expect(out[0].filingSiteCount).toBe(1)
  })

  it('returns pct null for a client with nothing required', () => {
    const out = rollUpByClient([det({ filed: 0, required: 0 })])
    expect(out[0].pct).toBeNull()
    expect(out[0].band).toBe('na')
  })

  it('sums open findings across a client', () => {
    const out = rollUpByClient([
      det({ detachmentId: 'a', openFindings: 3 }),
      det({ detachmentId: 'b', openFindings: 4 }),
    ])
    expect(out[0].openFindings).toBe(7)
  })

  it('falls back to a label when a client id has no name', () => {
    const out = rollUpByClient([det({ clientId: 'c9', clientName: '' })])
    expect(out[0].clientName).toBe('(Unknown client)')
  })
})

describe('deriveOnDutyNoRounds', () => {
  // 06:00 PHT on 2026-09-02: all of 2026-09-01 has ended, nothing after is due.
  const NOW = Date.parse('2026-09-02T06:00:00+08:00')
  // Annotated so `shift` keeps its InspectionShift literal type instead of
  // widening to string — the production signature stays pinned to
  // ComplianceCellWithDet rather than being loosened to fit a fixture.
  const cell = (over: Partial<ComplianceCellWithDet> = {}): ComplianceCellWithDet => ({
    detachment_id: 'd1', assignment_id: 'a1', supervisory_post_id: 'sp1',
    area_code: 'T1', area_name: 'Tower 1', shift: 'DS', day: '2026-09-01',
    filed: 0, required: 4, supervisor_employee_id: 'e1', supervisor_name: 'Dela Cruz',
    dar_filed: true, ...over,
  })
  const names = { d1: 'Site 1' }

  it('flags a supervisor who signed on and filed nothing', () => {
    const out = deriveOnDutyNoRounds([cell()], names, NOW, {})
    expect(out).toHaveLength(1)
    expect(out[0].supervisorName).toBe('Dela Cruz')
    expect(out[0].filed).toBe(0)
  })

  it('ignores a cell with no DAR — that is unattributed, not an accusation', () => {
    const out = deriveOnDutyNoRounds([cell({ dar_filed: false })], names, NOW, {})
    expect(out).toEqual([])
  })

  it('ignores a cell where rounds were filed', () => {
    expect(deriveOnDutyNoRounds([cell({ filed: 2 })], names, NOW, {})).toEqual([])
  })

  it('ignores a cell with nothing required', () => {
    expect(deriveOnDutyNoRounds([cell({ required: 0 })], names, NOW, {})).toEqual([])
  })

  it('ignores future days', () => {
    expect(deriveOnDutyNoRounds([cell({ day: '2026-09-05' })], names, NOW, {})).toEqual([])
  })

  it('sorts most recent first', () => {
    const out = deriveOnDutyNoRounds(
      [cell({ day: '2026-08-30' }), cell({ day: '2026-09-01' })], names, NOW, {},
    )
    expect(out.map((r) => r.day)).toEqual(['2026-09-01', '2026-08-30'])
  })
})

describe('deriveOnDutyNoRounds — due gate', () => {
  const D = '2026-09-10'
  const at = (date: string, hm: string) => Date.parse(`${date}T${hm}:00+08:00`)
  const cellOn = (day: string, shift: 'DS' | 'NS'): ComplianceCellWithDet => ({
    detachment_id: 'd1', assignment_id: `a-${shift}`, supervisory_post_id: 'sp1',
    area_code: 'T1', area_name: 'Tower 1', shift, day,
    filed: 0, required: 4, supervisor_employee_id: 'e1', supervisor_name: 'Dela Cruz', dar_filed: true,
  })
  const names = { d1: 'Site 1' }
  const keys = (nowMs: number, windows = {}) =>
    deriveOnDutyNoRounds([cellOn(D, 'DS'), cellOn(D, 'NS'), cellOn('2026-09-09', 'NS')], names, nowMs, windows)
      .map((r) => `${r.day}${r.shift}`)

  it('today NS at 10:00 is not flagged; yesterday NS (ended 06:00) is', () => {
    expect(keys(at(D, '10:00'))).toEqual(['2026-09-09NS'])
  })
  it('yesterday NS still running at 05:00 is not flagged', () => {
    expect(keys(at(D, '05:00'))).toEqual([])
  })
  it('today DS flagged after it ends (18:30) but not at 12:00', () => {
    expect(keys(at(D, '12:00'))).toEqual(['2026-09-09NS'])
    expect(keys(at(D, '18:30'))).toEqual(['2026-09-10DS', '2026-09-09NS'])
  })
  it("uses the detachment's own round windows", () => {
    const windows = { d1: [{ id: 'x', detachment_id: 'd1', shift: 'DS', round_no: 1, start_time: '07:00:00', end_time: '19:00:00', created_at: '', updated_at: '' }] }
    expect(keys(at(D, '18:30'), windows as never)).toEqual(['2026-09-09NS'])
  })
})
