import { describe, it, expect } from 'vitest'
import { parseSheetDate, daysBetween } from '../dates'

describe('parseSheetDate', () => {
  it('parses month-name formats incl. Sept/June spellings', () => {
    expect(parseSheetDate('May 12, 2025')).toBe('2025-05-12')
    expect(parseSheetDate('Sept 16, 2021')).toBe('2021-09-16')
    expect(parseSheetDate('June 3, 2024')).toBe('2024-06-03')
    expect(parseSheetDate('Dec 1 2023')).toBe('2023-12-01')
  })
  it('parses D-MMM-YYYY', () => {
    expect(parseSheetDate('1-Nov-2021')).toBe('2021-11-01')
    expect(parseSheetDate('30-Nov-2021')).toBe('2021-11-30')
  })
  it('parses numeric M/D/YY and MM-DD-YYYY (month-first, day-first rescue)', () => {
    expect(parseSheetDate('10/26/21')).toBe('2021-10-26')
    expect(parseSheetDate('11-17-2021')).toBe('2021-11-17')
    expect(parseSheetDate('17-11-2021')).toBe('2021-11-17') // day-first entry rescued
    expect(parseSheetDate('1/8/22')).toBe('2022-01-08')
  })
  it('parses Excel serials', () => {
    expect(parseSheetDate('44834')).toBe('2022-09-30')
  })
  it('returns null for junk, never throws', () => {
    for (const junk of ['', '-', 'Tentative', 'CONFIRM', 'DS', '2021', 'Feb 30, 2022', '13/13/21', null, undefined]) {
      expect(parseSheetDate(junk as string | null)).toBeNull()
    }
  })
})

describe('daysBetween', () => {
  it('signed day difference', () => {
    expect(daysBetween('2024-01-01', '2024-01-04')).toBe(3)
    expect(daysBetween('2024-01-04', '2024-01-01')).toBe(-3)
    expect(daysBetween('2024-02-28', '2024-03-01')).toBe(2) // leap year
  })
})
