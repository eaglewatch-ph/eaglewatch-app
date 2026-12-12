import { describe, it, expect } from 'vitest'
import {
  formatDateLabel,
  formatHourAmPm,
  parseTimeToHours,
  formatExtensionTimeRange,
  formatUndertimeTimeRange,
  formatUnmannedTimeRange,
} from '@/lib/deviation/format-time-range'

describe('formatDateLabel', () => {
  it('renders "May 21, 2026"', () => {
    expect(formatDateLabel('2026-05-21')).toBe('May 21, 2026')
  })
  it('renders "Jan 1, 2025"', () => {
    expect(formatDateLabel('2025-01-01')).toBe('Jan 1, 2025')
  })
})

describe('formatHourAmPm', () => {
  it('21 → 9:00PM', () => { expect(formatHourAmPm(21)).toBe('9:00PM') })
  it('9 → 9:00AM', () => { expect(formatHourAmPm(9)).toBe('9:00AM') })
  it('12 → 12:00PM', () => { expect(formatHourAmPm(12)).toBe('12:00PM') })
  it('0 → 12:00AM', () => { expect(formatHourAmPm(0)).toBe('12:00AM') })
  it('21.5 → 9:30PM', () => { expect(formatHourAmPm(21.5)).toBe('9:30PM') })
  it('25 (wraps) → 1:00AM', () => { expect(formatHourAmPm(25)).toBe('1:00AM') })
})

describe('parseTimeToHours', () => {
  it('"18:00" → 18', () => { expect(parseTimeToHours('18:00')).toBe(18) })
  it('"18:30:00" → 18.5', () => { expect(parseTimeToHours('18:30:00')).toBe(18.5) })
  it('null → null', () => { expect(parseTimeToHours(null)).toBeNull() })
  it('malformed → null', () => { expect(parseTimeToHours('not-a-time')).toBeNull() })
})

describe('formatExtensionTimeRange', () => {
  it('renders full duty window + variance for a 1h extension', () => {
    expect(formatExtensionTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: 7,
      scheduledEndHours: 19,
      extensionHours: 1,
    })).toBe('May 21, 2026 7:00AM - 7:00PM → 7:00PM - 8:00PM (1 Hr)')
  })

  it('handles 2-hour extension (plural Hrs)', () => {
    expect(formatExtensionTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: 7,
      scheduledEndHours: 19,
      extensionHours: 2,
    })).toBe('May 21, 2026 7:00AM - 7:00PM → 7:00PM - 9:00PM (2 Hrs)')
  })

  it('omits the duty window when shift start is missing but keeps variance + date', () => {
    expect(formatExtensionTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: null,
      scheduledEndHours: 19,
      extensionHours: 1,
    })).toBe('May 21, 2026 → 7:00PM - 8:00PM (1 Hr)')
  })

  it('falls back when scheduledEndHours is unknown', () => {
    expect(formatExtensionTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: 7,
      scheduledEndHours: null,
      extensionHours: 1.5,
    })).toBe('+1.5 Hrs')
  })
})

describe('formatUndertimeTimeRange', () => {
  it('renders full duty window + variance for 2h undertime — matches user-spec example', () => {
    expect(formatUndertimeTimeRange({
      workDate: '2026-04-27',
      shiftStartHours: 7,
      scheduledEndHours: 19,
      shortageHours: 2,
    })).toBe('Apr 27, 2026 7:00AM - 7:00PM → 5:00PM - 7:00PM (2 Hrs)')
  })

  it('singular for 1h shortage', () => {
    expect(formatUndertimeTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: 7,
      scheduledEndHours: 19,
      shortageHours: 1,
    })).toBe('May 21, 2026 7:00AM - 7:00PM → 6:00PM - 7:00PM (1 Hr)')
  })
})

describe('formatUnmannedTimeRange', () => {
  it('renders bare date + range for a 9AM-9PM DS shift', () => {
    expect(formatUnmannedTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: 9,
      shiftEndHours: 21,
    })).toBe('May 21, 2026 9:00AM - 9:00PM (12 Hrs)')
  })

  it('handles NS crossing midnight', () => {
    expect(formatUnmannedTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: 18,
      shiftEndHours: 6,
    })).toBe('May 21, 2026 6:00PM - 6:00AM (12 Hrs)')
  })

  it('falls back when shift times are unknown', () => {
    expect(formatUnmannedTimeRange({
      workDate: '2026-05-21',
      shiftStartHours: null,
      shiftEndHours: null,
    })).toBe('Shift time unknown')
  })
})
