import { describe, it, expect } from 'vitest'
import { computeDurationMins, isOvernight } from '@/lib/sa-other/duration'

describe('computeDurationMins', () => {
  it('returns same-day duration in minutes', () => {
    expect(computeDurationMins({
      activity_date: '2026-05-18',
      end_date:      '2026-05-18',
      time_in:       '09:00',
      time_out:      '17:30',
    })).toBe(8 * 60 + 30)
  })

  it('returns overnight duration spanning midnight', () => {
    // May 18 23:00 → May 19 01:00 = 2 hours
    expect(computeDurationMins({
      activity_date: '2026-05-18',
      end_date:      '2026-05-19',
      time_in:       '23:00',
      time_out:      '01:00',
    })).toBe(120)
  })

  it('returns multi-day duration', () => {
    // May 18 22:00 → May 20 03:00 = 29 hours
    expect(computeDurationMins({
      activity_date: '2026-05-18',
      end_date:      '2026-05-20',
      time_in:       '22:00',
      time_out:      '03:00',
    })).toBe(29 * 60)
  })

  it('accepts time strings with seconds (HH:MM:SS)', () => {
    expect(computeDurationMins({
      activity_date: '2026-05-18',
      end_date:      '2026-05-18',
      time_in:       '09:00:00',
      time_out:      '10:30:00',
    })).toBe(90)
  })

  it('returns 0 (never negative) for malformed input', () => {
    expect(computeDurationMins({
      activity_date: '2026-05-18',
      end_date:      '2026-05-18',
      time_in:       '10:00',
      time_out:      '09:00',
    })).toBe(0)
  })
})

describe('isOvernight', () => {
  it('returns false when end_date == activity_date', () => {
    expect(isOvernight({ activity_date: '2026-05-18', end_date: '2026-05-18' })).toBe(false)
  })

  it('returns true when end_date > activity_date', () => {
    expect(isOvernight({ activity_date: '2026-05-18', end_date: '2026-05-19' })).toBe(true)
  })
})
