import { describe, it, expect } from 'vitest'
import { shiftEndMinuteFor, shiftStartMinuteFor, isCellDue, cellState, normToShiftTimeline } from './coverage'
import type { InspectionRoundWindow } from './types'

const w = (shift: 'DS' | 'NS', round_no: number, start_time: string, end_time: string): InspectionRoundWindow =>
  ({ id: `${shift}-${round_no}`, detachment_id: 'd', shift, round_no, start_time, end_time,
     created_at: '', updated_at: '' } as InspectionRoundWindow)

describe('shiftEndMinuteFor', () => {
  it('DS uses the max raw end minute', () => {
    // last DS window ends 18:00 -> 1080
    expect(shiftEndMinuteFor([w('DS', 1, '06:00:00', '09:00:00'), w('DS', 2, '15:00:00', '18:00:00')], 'DS')).toBe(1080)
  })
  it('NS normalizes onto the noon-pivot timeline (06:00 end -> 1080)', () => {
    // NS windows 18:00->21:00 and 03:00->06:00; end 06:00 normalized = (360+1440-720)%1440 = 1080
    expect(shiftEndMinuteFor([w('NS', 1, '18:00:00', '21:00:00'), w('NS', 4, '03:00:00', '06:00:00')], 'NS')).toBe(1080)
  })
  it('falls back to the nominal end when no windows exist', () => {
    expect(shiftEndMinuteFor([], 'DS')).toBe(1080)          // 18:00
    expect(shiftEndMinuteFor([], 'NS')).toBe(1080)          // 06:00 normalized
  })
})

// PHT wall-clock instant on a given date.
const pht = (date: string, hm: string) => Date.parse(`${date}T${hm}:00+08:00`)

describe('normToShiftTimeline', () => {
  it('leaves DS alone and pivots NS at noon', () => {
    expect(normToShiftTimeline(600, 'DS')).toBe(600)
    expect(normToShiftTimeline(12 * 60, 'NS')).toBe(0)
    expect(normToShiftTimeline(5 * 60, 'NS')).toBe(17 * 60)
    expect(normToShiftTimeline(6 * 60, 'NS')).toBe(1080)
  })
})

describe('isCellDue (nominal DS 06-18 / NS 18-06)', () => {
  const D = '2026-07-10'
  it('past days are due, future days are not (both shifts, any hour)', () => {
    for (const hm of ['00:30', '10:00', '23:59']) {
      expect(isCellDue({ day: '2026-07-08', shift: 'DS' }, pht(D, hm), [])).toBe(true)
      expect(isCellDue({ day: '2026-07-08', shift: 'NS' }, pht(D, hm), [])).toBe(true)
      expect(isCellDue({ day: '2026-07-11', shift: 'DS' }, pht(D, hm), [])).toBe(false)
      expect(isCellDue({ day: '2026-07-11', shift: 'NS' }, pht(D, hm), [])).toBe(false)
    }
  })
  it('today NS is not due at 10:00 (not started) nor 23:59 (still running)', () => {
    expect(isCellDue({ day: D, shift: 'NS' }, pht(D, '10:00'), [])).toBe(false)
    expect(isCellDue({ day: D, shift: 'NS' }, pht(D, '23:59'), [])).toBe(false)
  })
  it('today NS becomes due once it ends at 06:00 next morning', () => {
    expect(isCellDue({ day: D, shift: 'NS' }, pht('2026-07-11', '05:59'), [])).toBe(false)
    expect(isCellDue({ day: D, shift: 'NS' }, pht('2026-07-11', '06:00'), [])).toBe(true)
    expect(isCellDue({ day: D, shift: 'NS' }, pht('2026-07-11', '13:00'), [])).toBe(true)
  })
  it('today DS is due only after 18:00', () => {
    expect(isCellDue({ day: D, shift: 'DS' }, pht(D, '12:00'), [])).toBe(false)
    expect(isCellDue({ day: D, shift: 'DS' }, pht(D, '17:59'), [])).toBe(false)
    expect(isCellDue({ day: D, shift: 'DS' }, pht(D, '18:00'), [])).toBe(true)
    expect(isCellDue({ day: D, shift: 'DS' }, pht(D, '18:30'), [])).toBe(true)
  })
  it('yesterday NS is still running at 05:00 today, due from 06:00 and at 13:00', () => {
    const yesterday = '2026-07-09'
    expect(isCellDue({ day: yesterday, shift: 'NS' }, pht(D, '05:00'), [])).toBe(false)
    expect(isCellDue({ day: yesterday, shift: 'NS' }, pht(D, '06:00'), [])).toBe(true)
    expect(isCellDue({ day: yesterday, shift: 'NS' }, pht(D, '13:00'), [])).toBe(true)
  })
  it('yesterday DS is always due', () => {
    expect(isCellDue({ day: '2026-07-09', shift: 'DS' }, pht(D, '00:05'), [])).toBe(true)
  })
})

describe('isCellDue (custom round windows)', () => {
  const D = '2026-07-10'
  const ws = [w('DS', 1, '07:00:00', '10:00:00'), w('DS', 2, '16:00:00', '19:00:00'),
              w('NS', 1, '19:00:00', '22:00:00'), w('NS', 2, '04:00:00', '07:00:00')]
  it('DS ends at the last window end (19:00), not the nominal 18:00', () => {
    expect(isCellDue({ day: D, shift: 'DS' }, pht(D, '18:30'), ws)).toBe(false)
    expect(isCellDue({ day: D, shift: 'DS' }, pht(D, '19:00'), ws)).toBe(true)
  })
  it('NS ends at 07:00 next morning', () => {
    expect(isCellDue({ day: D, shift: 'NS' }, pht('2026-07-11', '06:30'), ws)).toBe(false)
    expect(isCellDue({ day: D, shift: 'NS' }, pht('2026-07-11', '07:00'), ws)).toBe(true)
  })
})

describe('shiftStartMinuteFor', () => {
  it('falls back to the nominal start (DS 06:00, NS 18:00 -> 360 on the noon pivot)', () => {
    expect(shiftStartMinuteFor([], 'DS')).toBe(360)
    expect(shiftStartMinuteFor([], 'NS')).toBe(360)
  })
  it('uses the earliest window start on the shift timeline', () => {
    expect(shiftStartMinuteFor([w('DS', 1, '07:00:00', '10:00:00'), w('DS', 2, '16:00:00', '19:00:00')], 'DS')).toBe(420)
    // NS 19:00 and 04:00: normalized 420 and 960 -> earliest is the 19:00 start.
    expect(shiftStartMinuteFor([w('NS', 1, '19:00:00', '22:00:00'), w('NS', 2, '04:00:00', '07:00:00')], 'NS')).toBe(420)
  })
})

describe('cellState', () => {
  const D = '2026-07-10'
  it('due once ended', () => {
    expect(cellState({ day: D, shift: 'DS', filed: 0 }, pht(D, '18:30'), [])).toBe('due')
    expect(cellState({ day: '2026-07-09', shift: 'NS', filed: 0 }, pht(D, '13:00'), [])).toBe('due')
  })
  it('today DS at 12:00 is in progress (started), even with 0 filed', () => {
    expect(cellState({ day: D, shift: 'DS', filed: 2 }, pht(D, '12:00'), [])).toBe('in-progress')
    expect(cellState({ day: D, shift: 'DS', filed: 0 }, pht(D, '12:00'), [])).toBe('in-progress')
  })
  it('today DS before 06:00 with nothing filed is pending', () => {
    expect(cellState({ day: D, shift: 'DS', filed: 0 }, pht(D, '05:00'), [])).toBe('pending')
  })
  it('today NS at 10:00 with 0 filed is pending; with filings it is in progress', () => {
    expect(cellState({ day: D, shift: 'NS', filed: 0 }, pht(D, '10:00'), [])).toBe('pending')
    expect(cellState({ day: D, shift: 'NS', filed: 1 }, pht(D, '10:00'), [])).toBe('in-progress')
  })
  it('today NS is in progress from 18:00, and so is yesterday NS at 05:00', () => {
    expect(cellState({ day: D, shift: 'NS', filed: 0 }, pht(D, '18:00'), [])).toBe('in-progress')
    expect(cellState({ day: '2026-07-09', shift: 'NS', filed: 0 }, pht(D, '05:00'), [])).toBe('in-progress')
  })
  it('future days are pending; respects custom windows', () => {
    expect(cellState({ day: '2026-07-11', shift: 'DS', filed: 0 }, pht(D, '12:00'), [])).toBe('pending')
    const ws = [w('DS', 1, '07:00:00', '19:00:00')]
    expect(cellState({ day: D, shift: 'DS', filed: 0 }, pht(D, '06:30'), ws)).toBe('pending')
    expect(cellState({ day: D, shift: 'DS', filed: 0 }, pht(D, '07:00'), ws)).toBe('in-progress')
  })
})
