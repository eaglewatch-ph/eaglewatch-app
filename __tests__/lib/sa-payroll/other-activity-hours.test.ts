import { describe, it, expect } from 'vitest'
import { otherActivityCells } from '@/lib/sa-payroll/other-activity-hours'

describe('otherActivityCells', () => {
  it('returns inclusive hour range for same-day activity', () => {
    expect(otherActivityCells({
      activity_date: '2026-05-18',
      end_date:      '2026-05-18',
      time_in:       '09:00',
      time_out:      '11:00',
    })).toEqual([
      { date: '2026-05-18', hour: 9 },
      { date: '2026-05-18', hour: 10 },
      { date: '2026-05-18', hour: 11 },
    ])
  })

  it('treats null end_date as same-day', () => {
    expect(otherActivityCells({
      activity_date: '2026-05-18',
      end_date:      null,
      time_in:       '14:00',
      time_out:      '14:00',
    })).toEqual([{ date: '2026-05-18', hour: 14 }])
  })

  it('wraps overnight: startH..23 day 1, 00..endH day 2', () => {
    expect(otherActivityCells({
      activity_date: '2026-05-18',
      end_date:      '2026-05-19',
      time_in:       '23:00',
      time_out:      '01:00',
    })).toEqual([
      { date: '2026-05-18', hour: 23 },
      { date: '2026-05-19', hour: 0 },
      { date: '2026-05-19', hour: 1 },
    ])
  })

  it('handles multi-hour overnight span', () => {
    const cells = otherActivityCells({
      activity_date: '2026-05-18',
      end_date:      '2026-05-19',
      time_in:       '22:00',
      time_out:      '02:00',
    })
    // day1: 22, 23 ; day2: 0, 1, 2
    expect(cells.map((c) => `${c.date}/${c.hour}`)).toEqual([
      '2026-05-18/22', '2026-05-18/23',
      '2026-05-19/0', '2026-05-19/1', '2026-05-19/2',
    ])
  })
})
