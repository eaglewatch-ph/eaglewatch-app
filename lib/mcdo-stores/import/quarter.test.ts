import { describe, it, expect } from 'vitest'
import { deriveQuarterFromFilename } from './quarter'

// Mid-month noon-UTC anchors: getMonth()/getFullYear() are stable in any host TZ.
const jun2026 = new Date('2026-06-15T12:00:00Z')
const jan2026 = new Date('2026-01-15T12:00:00Z')

describe('deriveQuarterFromFilename', () => {
  it('reads the month from an "as of <Month>" filename, current year', () => {
    expect(deriveQuarterFromFilename('Consolidated Org Chart as of May.xlsx', jun2026)).toBe('May 2026')
  })
  it('rolls a later-than-now month back to the previous year', () => {
    expect(deriveQuarterFromFilename('Org Chart as of December.xlsx', jan2026)).toBe('December 2025')
    expect(deriveQuarterFromFilename('chart as of August.xlsx', jun2026)).toBe('August 2025')
  })
  it('respects an explicit 4-digit year in the filename', () => {
    expect(deriveQuarterFromFilename('Org Chart as of May 2025.xlsx', jun2026)).toBe('May 2025')
  })
  it('accepts 3-letter month abbreviations', () => {
    expect(deriveQuarterFromFilename('orgchart-mar.xlsx', jun2026)).toBe('March 2026')
  })
  it('falls back to the current month when no month is found', () => {
    expect(deriveQuarterFromFilename('stores-export.csv', jun2026)).toBe('June 2026')
  })
})

describe('deriveQuarterFromFilename edge cases (#2259)', () => {
  const jun = new Date('2026-06-15T12:00:00Z')
  it('finds the month and year across underscores', () => {
    expect(deriveQuarterFromFilename('Org_Chart_as_of_May_2026.xlsx', jun)).toBe('May 2026')
    expect(deriveQuarterFromFilename('Org_Chart_as_of_March.xlsx', jun)).toBe('March 2026')
  })
  it('reads "Sept"', () => {
    expect(deriveQuarterFromFilename('chart as of Sept 2025.xlsx', jun)).toBe('September 2025')
    expect(deriveQuarterFromFilename('chart-sept.xlsx', jun)).toBe('September 2025')
  })
  it('uses the PHT month and year of "now", not the runtime zone', () => {
    // 17:00 UTC on 30 June is 01:00 on 1 July in Manila
    expect(deriveQuarterFromFilename('stores-export.csv', new Date('2026-06-30T17:00:00Z'))).toBe('July 2026')
    expect(deriveQuarterFromFilename('chart as of July.xlsx', new Date('2026-06-30T17:00:00Z'))).toBe('July 2026')
    // 20:00 UTC on 31 December is 04:00 on 1 January in Manila
    expect(deriveQuarterFromFilename('stores-export.csv', new Date('2026-12-31T20:00:00Z'))).toBe('January 2027')
  })
})
