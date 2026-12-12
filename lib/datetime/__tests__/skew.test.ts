// lib/datetime/__tests__/skew.test.ts
import { describe, it, expect } from 'vitest'
import {
  SKEW_WARN_MS,
  confirmOffsetMs,
  skewSeverity,
  skewDirection,
  skewBucket,
  formatSkewDuration,
  formatSkewMessage,
} from '../skew'

describe('confirmOffsetMs', () => {
  it('uses the RTT midpoint of t0/t1 against the server instant', () => {
    // Device fires at 1000, response lands at 1200 (200ms RTT). Midpoint 1100.
    // Server says its clock reads 1700 → offset (server - device) = 600.
    const offset = confirmOffsetMs({ t0: 1000, t1: 1200, serverNowMs: 1700 })
    expect(offset).toBe(600)
  })

  it('is zero when server and device midpoint agree exactly', () => {
    expect(confirmOffsetMs({ t0: 1000, t1: 1000, serverNowMs: 1000 })).toBe(0)
  })

  it('is negative when the device is ahead of the server', () => {
    // Midpoint 2000, server says 1000 → device is 1000ms ahead.
    const offset = confirmOffsetMs({ t0: 1900, t1: 2100, serverNowMs: 1000 })
    expect(offset).toBe(-1000)
  })
})

describe('skewSeverity', () => {
  it('is "ok" just under the 5-minute threshold', () => {
    expect(skewSeverity(SKEW_WARN_MS - 1)).toBe('ok')
    expect(skewSeverity(299_999)).toBe('ok')
  })

  it('is "ok" exactly AT the threshold (strict >)', () => {
    expect(skewSeverity(SKEW_WARN_MS)).toBe('ok')
    expect(skewSeverity(300_000)).toBe('ok')
  })

  it('is "warn" just over the threshold', () => {
    expect(skewSeverity(SKEW_WARN_MS + 1)).toBe('warn')
    expect(skewSeverity(300_001)).toBe('warn')
  })

  it('uses the absolute value — a device ahead of server also warns', () => {
    expect(skewSeverity(-300_001)).toBe('warn')
    expect(skewSeverity(-299_999)).toBe('ok')
  })
})

describe('skewDirection', () => {
  it('"behind" for a positive offset (server ahead of device)', () => {
    expect(skewDirection(600_000)).toBe('behind')
  })

  it('"ahead" for a negative offset (device ahead of server)', () => {
    expect(skewDirection(-600_000)).toBe('ahead')
  })
})

describe('skewBucket', () => {
  it('buckets small, medium, large and very large |offset|', () => {
    expect(skewBucket(30_000)).toBe('<1m')
    expect(skewBucket(-30_000)).toBe('<1m')
    expect(skewBucket(120_000)).toBe('1-5m')
    expect(skewBucket(10 * 60_000)).toBe('5-60m')
    expect(skewBucket(-10 * 60_000)).toBe('5-60m')
    expect(skewBucket(2 * 3_600_000)).toBe('>1h')
  })

  it('switches bucket exactly at the 1-hour boundary', () => {
    expect(skewBucket(3_600_000 - 1)).toBe('5-60m')
    expect(skewBucket(3_600_000)).toBe('>1h')
  })

  it('switches bucket exactly at the 1-minute boundary', () => {
    expect(skewBucket(60_000 - 1)).toBe('<1m')
    expect(skewBucket(60_000)).toBe('1-5m')
  })
})

describe('formatSkewDuration', () => {
  it('formats sub-hour offsets as minutes', () => {
    expect(formatSkewDuration(10 * 60_000)).toBe('10 min')
    expect(formatSkewDuration(1 * 60_000)).toBe('1 min')
  })

  it('rounds to the nearest minute, minimum 1', () => {
    expect(formatSkewDuration(30_000)).toBe('1 min') // 30s rounds up, floors at 1
    expect(formatSkewDuration(90_000)).toBe('2 min') // 1.5 min rounds to 2
  })

  it('formats hour-scale offsets as "H h M min"', () => {
    expect(formatSkewDuration(2 * 3_600_000 + 5 * 60_000)).toBe('2 h 5 min')
  })

  it('drops the minutes when exactly on the hour', () => {
    expect(formatSkewDuration(3 * 3_600_000)).toBe('3 h')
  })

  it('formats day-scale offsets as "N days"', () => {
    expect(formatSkewDuration(3 * 86_400_000)).toBe('3 days')
  })

  it('uses singular "day" for exactly one day', () => {
    expect(formatSkewDuration(1 * 86_400_000)).toBe('1 day')
  })

  it('takes the absolute value of a negative input', () => {
    expect(formatSkewDuration(-10 * 60_000)).toBe('10 min')
  })
})

describe('formatSkewMessage', () => {
  it('pairs the duration with "behind" for a positive offset', () => {
    expect(formatSkewMessage(10 * 60_000)).toEqual({ duration: '10 min', direction: 'behind' })
  })

  it('pairs the duration with "ahead" for a negative offset', () => {
    expect(formatSkewMessage(-10 * 60_000)).toEqual({ duration: '10 min', direction: 'ahead' })
  })
})
