import { describe, it, expect } from 'vitest'
import { describeViolation, flattenViolationData } from '@/lib/manhour/violation-labels'

// ---------------------------------------------------------------------------
// DAR-blind: 3 live-data types (exact example inputs from the spec)
// ---------------------------------------------------------------------------

describe('describeViolation — excessive_io', () => {
  it('shows OUT side when only OUT exceeds threshold', () => {
    expect(describeViolation('excessive_io', { threshold: 5, clusterSizeIn: 0, clusterSizeOut: 41 }))
      .toBe('41 OUT scans at once (limit 5)')
  })

  it('shows IN side when only IN exceeds threshold', () => {
    expect(describeViolation('excessive_io', { threshold: 5, clusterSizeIn: 8, clusterSizeOut: 0 }))
      .toBe('8 IN scans at once (limit 5)')
  })

  it('shows both sides when both exceed threshold', () => {
    expect(describeViolation('excessive_io', { threshold: 5, clusterSizeIn: 7, clusterSizeOut: 9 }))
      .toBe('7 IN / 9 OUT scans at once (limit 5)')
  })
})

describe('describeViolation — successive_do', () => {
  it('formats consecutive missing dates as a range', () => {
    expect(describeViolation('successive_do', { pattern: '4:1', missingDates: ['2026-02-04', '2026-02-05'] }))
      .toBe('Broke the 4:1 day-off pattern — missed Feb 4–Feb 5')
  })

  it('formats non-consecutive missing dates as a comma list', () => {
    const result = describeViolation('successive_do', { pattern: '5:1', missingDates: ['2026-02-04', '2026-02-08'] })
    expect(result).toBe('Broke the 5:1 day-off pattern — missed Feb 4, Feb 8')
  })
})

describe('describeViolation — workday_pattern', () => {
  it('formats the sentence with all keys', () => {
    expect(describeViolation('workday_pattern', { pattern: '4:1', periodDays: 16, expectedMin: 12, workDaysScanned: 10 }))
      .toBe('Worked 10 of 12 expected days (4:1 over 16 days)')
  })
})

// ---------------------------------------------------------------------------
// DAR-coupled: 8 types
// ---------------------------------------------------------------------------

describe('describeViolation — tardiness_mounting', () => {
  it('includes minutes late + scan time + cutoff time', () => {
    const result = describeViolation('tardiness_mounting', {
      minutesLate: 8,
      scanInAt: '2026-02-04T00:08:00.000Z', // 08:08 PHT
      mountingCutoffPHT: '2026-02-04T00:00:00.000Z', // 08:00 PHT
      shiftStartPHT: '2026-02-04T00:00:00.000Z',
    })
    expect(result).toContain('8 min late at mounting')
  })
})

describe('describeViolation — tardiness_duty', () => {
  it('includes minutes late', () => {
    const result = describeViolation('tardiness_duty', {
      minutesLate: 15,
      scanInAt: '2026-02-04T00:15:00.000Z',
      shiftStartPHT: '2026-02-04T00:00:00.000Z',
    })
    expect(result).toContain('15 min late on duty')
  })
})

describe('describeViolation — no_time_in', () => {
  it('says no time-in scan and shows out time', () => {
    const result = describeViolation('no_time_in', {
      darTimeIn: null,
      scanOutAt: '2026-02-04T09:00:00.000Z', // 17:00 PHT
    })
    expect(result).toContain('No time-in scan')
    expect(result).toContain('17:00')
  })
})

describe('describeViolation — no_time_out', () => {
  it('says no time-out scan and shows in time', () => {
    const result = describeViolation('no_time_out', {
      darTimeOut: null,
      scanInAt: '2026-02-04T00:00:00.000Z', // 08:00 PHT
    })
    expect(result).toContain('No time-out scan')
    expect(result).toContain('08:00')
  })
})

describe('describeViolation — wrong_io_setting', () => {
  it('mentions out-of-order scans', () => {
    const result = describeViolation('wrong_io_setting', {
      scanInAt: '2026-02-04T09:30:00.000Z',
      scanOutAt: '2026-02-04T00:30:00.000Z',
    })
    expect(result).toContain('Wrong I/O setting')
    expect(result).toContain('out-of-order')
  })
})

describe('describeViolation — undertime', () => {
  it('shows rendered and prescribed hours', () => {
    expect(describeViolation('undertime', { hoursRendered: 7.2, prescribed: 8, shortfallHours: 0.8 }))
      .toBe('Rendered 7.2h of 8h (short 0.8h)')
  })
})

describe('describeViolation — relief_late_arrival', () => {
  it('shows minutes late and both times', () => {
    const result = describeViolation('relief_late_arrival', {
      minutesLate: 25,
      reliefExpectedAt: '2026-02-04T00:00:00.000Z', // 08:00 PHT
      reliefArrivedAt: '2026-02-04T00:25:00.000Z',  // 08:25 PHT
      sourceDetachmentId: null,
      threshold: 15,
    })
    expect(result).toContain('25 min late')
    expect(result).toContain('08:00')
    expect(result).toContain('08:25')
  })
})

describe('describeViolation — equitable_day_off_violation', () => {
  it('shows taken and required day-offs', () => {
    expect(describeViolation('equitable_day_off_violation', { dayOffsTaken: 0, expectedMin: 2, periodDays: 16 }))
      .toBe('Only 0 day-offs taken of 2 required (in 16-day period)')
  })

  it('uses singular "day-off" for exactly 1 taken', () => {
    const result = describeViolation('equitable_day_off_violation', { dayOffsTaken: 1, expectedMin: 2, periodDays: 16 })
    expect(result).toContain('1 day-off taken')
  })
})

// ---------------------------------------------------------------------------
// Fallback behaviour
// ---------------------------------------------------------------------------

describe('describeViolation — fallback', () => {
  it('returns flattenViolationData output for an unknown type', () => {
    const data = { foo: 'bar', count: 3 }
    const result = describeViolation('unknown_type_xyz', data)
    // Should be non-empty and match the flat dump format
    expect(result.length).toBeGreaterThan(0)
    expect(result).toBe(flattenViolationData(data))
  })

  it('does not crash when data is empty', () => {
    expect(() => describeViolation('excessive_io', {})).not.toThrow()
  })

  it('does not crash when data has partial keys', () => {
    expect(() => describeViolation('tardiness_duty', { minutesLate: 10 })).not.toThrow()
  })

  it('does not crash on undefined-like values', () => {
    expect(() => describeViolation('successive_do', { pattern: null, missingDates: null })).not.toThrow()
  })
})
