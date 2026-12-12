import { describe, expect, it } from 'vitest'
import {
  aggregateTiles, buildScorecards, cellAttributionLabel, cellPct, complianceBand,
  effDateUtcRange, fallbackHalfMonth, formatCellCount, formatCreditedChecks, groupCellsByAssignment,
  NO_DAR_KEY, overallBand, type ComplianceCell, type ComplianceTiles,
} from './compliance'
import type { DueClock } from './coverage'
import type { InspectionRoundWindow } from './types'

/** Clock at 06:00 PHT the morning after `day`: every shift of `day` has ended and
 *  nothing later is due — i.e. what the old date-only "day <= today" gate meant. */
const through = (day: string): DueClock =>
  ({ nowMs: Date.parse(`${day}T06:00:00+08:00`) + 24 * 3600 * 1000, windows: [] })

function cell(over: Partial<ComplianceCell>): ComplianceCell {
  return {
    assignment_id: 'a1', supervisory_post_id: 'sp1', area_code: 'T1S',
    area_name: 'Tower 1 Supervisor', shift: 'DS', day: '2026-07-01',
    filed: 0, required: 24, supervisor_employee_id: 'e1',
    supervisor_name: 'Juan Cruz', dar_filed: true,
    ...over,
  }
}

describe('cellPct / complianceBand / formatCellCount', () => {
  it('caps over-filing at 100', () => {
    expect(cellPct(5, 4)).toBe(100)
  })
  it('rounds normally', () => {
    expect(cellPct(20, 24)).toBe(83)
  })
  it('required 0 → null (not applicable)', () => {
    expect(cellPct(3, 0)).toBeNull()
  })
  it('bands: 0 distinct, 1-59 red, 60-84 amber, >=85 green', () => {
    expect(complianceBand(0, 24)).toBe('zero')
    expect(complianceBand(1, 100)).toBe('red')       // 1%
    expect(complianceBand(59, 100)).toBe('red')
    expect(complianceBand(60, 100)).toBe('amber')
    expect(complianceBand(84, 100)).toBe('amber')
    expect(complianceBand(85, 100)).toBe('green')
    expect(complianceBand(5, 4)).toBe('green')       // over-filing
    expect(complianceBand(0, 0)).toBe('na')
  })
  it('over-filing renders as raw counts', () => {
    expect(formatCellCount(5, 4)).toBe('5/4')
    expect(formatCellCount(20, 24)).toBe('20/24')
  })
})

describe('effDateUtcRange', () => {
  // PHT = UTC+8. DS day = [00:00, 24:00) PHT; NS day = [12:00, next 12:00) PHT.
  it('DS: the PHT calendar day', () => {
    expect(effDateUtcRange('DS', '2026-07-01')).toEqual({
      gteUtc: '2026-06-30T16:00:00.000Z',
      ltUtc: '2026-07-01T16:00:00.000Z',
    })
  })
  it('NS: noon to next noon PHT', () => {
    expect(effDateUtcRange('NS', '2026-07-01')).toEqual({
      gteUtc: '2026-07-01T04:00:00.000Z',
      ltUtc: '2026-07-02T04:00:00.000Z',
    })
  })
})

describe('aggregateTiles', () => {
  const cells = [
    cell({ day: '2026-07-01', filed: 24, required: 24 }),          // 100%
    cell({ day: '2026-07-01', assignment_id: 'a2', filed: 0 }),    // zero day
    cell({ day: '2026-07-02', filed: 30, required: 24 }),          // over-filed
    cell({ day: '2026-07-09', filed: 0 }),                         // FUTURE — excluded
  ]
  const tiles = aggregateTiles(cells, through('2026-07-05'))
  it('excludes future days from every number', () => {
    expect(tiles.totalRequired).toBe(72)   // 3 past cells × 24
    expect(tiles.totalFiled).toBe(54)      // 24 + 0 + 30
  })
  it('overall pct uses min(filed, required) per cell', () => {
    // (24 + 0 + 24) / 72 = 66.67 → 67
    expect(tiles.overallPct).toBe(67)
  })
  it('counts zero-check area-days', () => {
    expect(tiles.zeroAreaDays).toBe(1)
  })
  it('exposes credited = sum of min(filed, required) per cell', () => {
    expect(tiles.totalCredited).toBe(48)   // 24 + 0 + 24 (the over-filed 30 is capped at 24)
  })
})

describe('buildScorecards', () => {
  const cells = [
    cell({ day: '2026-07-01', filed: 24, required: 24 }),
    cell({ day: '2026-07-02', filed: 12, required: 24 }),
    cell({ day: '2026-07-03', assignment_id: 'a2', supervisor_employee_id: 'e2',
           supervisor_name: 'Maria Reyes', filed: 4, required: 4 }),
    cell({ day: '2026-07-04', supervisor_employee_id: null, supervisor_name: null,
           dar_filed: false, filed: 0, required: 24 }),
    cell({ day: '2026-07-09', filed: 0 }),  // future — excluded
  ]
  const cards = buildScorecards(cells, through('2026-07-05'))
  it('groups by supervisor with pct and zero-days', () => {
    const juan = cards.find((c) => c.employeeId === 'e1')!
    expect(juan.name).toBe('Juan Cruz')
    expect(juan.filed).toBe(36)
    expect(juan.required).toBe(48)
    expect(juan.pct).toBe(75)
    expect(juan.areaDays).toBe(2)
    expect(juan.zeroDays).toBe(0)
    const maria = cards.find((c) => c.employeeId === 'e2')!
    expect(maria.pct).toBe(100)
  })
  it('exposes credited (capped per cell) next to the raw filed count', () => {
    const over = buildScorecards([
      cell({ day: '2026-07-01', filed: 30, required: 24 }),   // over-filed: credits 24
      cell({ day: '2026-07-02', filed: 12, required: 24 }),   // credits 12
    ], through('2026-07-05'))[0]
    expect(over.filed).toBe(42)
    expect(over.required).toBe(48)
    expect(over.credited).toBe(36)
    expect(over.pct).toBe(75)   // pct math unchanged: credited / required
  })
  it('no-DAR cells collect under the NO_DAR bucket, never a person', () => {
    const nodar = cards.find((c) => c.employeeId === NO_DAR_KEY)!
    expect(nodar.name).toBe('Unattributed')
    expect(nodar.areaDays).toBe(1)
    expect(nodar.zeroDays).toBe(1)
    expect(nodar.pct).toBe(0)
  })
  it('sorts people by pct ascending (worst first), no-DAR last', () => {
    expect(cards[cards.length - 1].employeeId).toBe(NO_DAR_KEY)
  })
  it('a DAR filed but supervisory post unmanned also lands in the NO_DAR bucket', () => {
    const unmanned = [
      cell({ day: '2026-07-01', supervisor_employee_id: null, supervisor_name: null,
             dar_filed: true, filed: 0, required: 24 }),
    ]
    const [card] = buildScorecards(unmanned, through('2026-07-05'))
    expect(card.employeeId).toBe(NO_DAR_KEY)
    expect(card.name).toBe('Unattributed')
  })
})

describe('cellAttributionLabel', () => {
  it('no DAR filed → "No DAR filed"', () => {
    expect(cellAttributionLabel({
      dar_filed: false, supervisor_employee_id: null, supervisor_name: null,
    })).toBe('No DAR filed')
  })
  it('DAR filed but supervisory post unmanned → "Supervisory post unmanned"', () => {
    expect(cellAttributionLabel({
      dar_filed: true, supervisor_employee_id: null, supervisor_name: null,
    })).toBe('Supervisory post unmanned')
  })
  it('DAR filed with a supervisor → the supervisor name', () => {
    expect(cellAttributionLabel({
      dar_filed: true, supervisor_employee_id: 'e1', supervisor_name: 'Juan Cruz',
    })).toBe('Juan Cruz')
  })
  it('DAR filed with a supervisor id but null name → "Unknown"', () => {
    expect(cellAttributionLabel({
      dar_filed: true, supervisor_employee_id: 'e1', supervisor_name: null,
    })).toBe('Unknown')
  })
})

describe('fallbackHalfMonth', () => {
  it('day <= 15 → first half', () => {
    expect(fallbackHalfMonth('2026-07-07')).toEqual({ start: '2026-07-01', end: '2026-07-15' })
  })
  it('day >= 16 → second half, end of month', () => {
    expect(fallbackHalfMonth('2026-07-20')).toEqual({ start: '2026-07-16', end: '2026-07-31' })
    expect(fallbackHalfMonth('2026-02-16')).toEqual({ start: '2026-02-16', end: '2026-02-28' })
  })
})

describe('groupCellsByAssignment', () => {
  it('one row per assignment, days in cell order, DS before NS', () => {
    const cells = [
      cell({ shift: 'NS', assignment_id: 'n1', day: '2026-07-01' }),
      cell({ day: '2026-07-01' }), cell({ day: '2026-07-02' }),
    ]
    const rows = groupCellsByAssignment(cells)
    expect(rows.map((r) => r.assignmentId)).toEqual(['a1', 'n1'])
    expect(rows[0].cells.map((c) => c.day)).toEqual(['2026-07-01', '2026-07-02'])
  })
})

describe('overallBand', () => {
  const tiles = (overallPct: number | null, totalFiled: number): ComplianceTiles =>
    ({ overallPct, totalFiled, totalRequired: 100, totalCredited: 0, zeroAreaDays: 0 })
  it('na when nothing was required', () => {
    expect(overallBand({ overallPct: null, totalFiled: 0, totalRequired: 0, totalCredited: 0, zeroAreaDays: 0 })).toBe('na')
  })
  it('zero when required but nothing filed', () => { expect(overallBand(tiles(0, 0))).toBe('zero') })
  it('matrix thresholds: ≥85 green / 60–84 amber / 1–59 red', () => {
    expect(overallBand(tiles(85, 10))).toBe('green')
    expect(overallBand(tiles(84, 10))).toBe('amber')
    expect(overallBand(tiles(60, 10))).toBe('amber')
    expect(overallBand(tiles(59, 10))).toBe('red')
  })
})

// ── Due gate: a shift counts only once it has ENDED ─────────────────────────
const D = '2026-07-10'
const clockAt = (date: string, hm: string, windows: InspectionRoundWindow[] = []): DueClock =>
  ({ nowMs: Date.parse(`${date}T${hm}:00+08:00`), windows })
const win = (shift: 'DS' | 'NS', round_no: number, start_time: string, end_time: string): InspectionRoundWindow =>
  ({ id: `${shift}-${round_no}`, detachment_id: 'd', shift, round_no, start_time, end_time,
     created_at: '', updated_at: '' } as InspectionRoundWindow)

describe('aggregateTiles / buildScorecards — only ended shifts are due', () => {
  const cells = [
    cell({ day: '2026-07-08', shift: 'DS', filed: 4, required: 4 }),
    cell({ day: '2026-07-09', shift: 'DS', assignment_id: 'ds', filed: 0, required: 4 }),   // yesterday DS: ended
    cell({ day: '2026-07-09', shift: 'NS', assignment_id: 'ns', filed: 0, required: 4 }),   // yesterday NS: ends 06:00 D
    cell({ day: D, shift: 'DS', assignment_id: 'ds', filed: 0, required: 4 }),               // today DS: ends 18:00
    cell({ day: D, shift: 'NS', assignment_id: 'ns', filed: 0, required: 4 }),               // today NS: ends 06:00 D+1
  ]
  const required = (c: DueClock) => aggregateTiles(cells, c).totalRequired
  const zeros = (c: DueClock) => aggregateTiles(cells, c).zeroAreaDays

  it('today NS (10:00, not started) is not a zero area-day; yesterday NS has ended', () => {
    const c = clockAt(D, '10:00')
    expect(required(c)).toBe(12)   // 07-08 DS + 07-09 DS + 07-09 NS
    expect(zeros(c)).toBe(2)       // the two zero cells of 07-09 only
  })
  it('today DS still running at 12:00 is not counted; counted at 18:30', () => {
    expect(required(clockAt(D, '12:00'))).toBe(12)
    expect(required(clockAt(D, '18:30'))).toBe(16)
    expect(zeros(clockAt(D, '18:30'))).toBe(3)
  })
  it('today NS is not due even at 23:59, and is due the next morning from 06:00', () => {
    expect(required(clockAt(D, '23:59'))).toBe(16)
    expect(required(clockAt('2026-07-11', '06:00'))).toBe(20)
  })
  it('yesterday NS still running at 05:00 is not counted; counted at 13:00', () => {
    expect(required(clockAt(D, '05:00'))).toBe(8)   // 07-08 DS + 07-09 DS
    expect(required(clockAt(D, '13:00'))).toBe(12)
  })
  it('past days are unchanged and future days never count', () => {
    expect(required(clockAt('2026-07-08', '23:00'))).toBe(4 + 0)  // only 07-08 DS (ended 18:00)
    expect(required(clockAt('2026-07-20', '12:00'))).toBe(20)
  })
  it('respects custom round windows (DS runs to 19:00)', () => {
    const ws = [win('DS', 1, '07:00:00', '19:00:00')]
    expect(required(clockAt(D, '18:30', ws))).toBe(12)
    expect(required(clockAt(D, '19:00', ws))).toBe(16)
  })
  it('scorecards use the same gate', () => {
    const areaDays = (c: DueClock) => buildScorecards(cells, c).reduce((n, s) => n + s.areaDays, 0)
    expect(areaDays(clockAt(D, '10:00'))).toBe(3)
    expect(areaDays(clockAt(D, '18:30'))).toBe(4)
    expect(areaDays(clockAt(D, '05:00'))).toBe(2)
  })
})

describe('formatCreditedChecks', () => {
  it('shows credited/required with no extra when nothing is over-filed', () => {
    expect(formatCreditedChecks(36, 48, 36)).toEqual({ text: '36/48', extra: 0 })
  })
  it('reports checks filed beyond the credited count as extra', () => {
    expect(formatCreditedChecks(224, 224, 823)).toEqual({ text: '224/224', extra: 599 })
  })
  it('handles required 0 (filed with nothing required is all extra)', () => {
    expect(formatCreditedChecks(0, 0, 0)).toEqual({ text: '0/0', extra: 0 })
    expect(formatCreditedChecks(0, 0, 3)).toEqual({ text: '0/0', extra: 3 })
  })
  it('never returns a negative extra', () => {
    expect(formatCreditedChecks(5, 10, 4).extra).toBe(0)
  })
})
