import { describe, it, expect } from 'vitest'
import { fmtDays, fmtMins, critBand, critBandLabel, shortDate, NBSP } from './format'

describe('ci format', () => {
  it('days and minutes with non-breaking spaces', () => {
    expect(fmtDays(10.66)).toBe(`10.7${NBSP}d`)
    expect(fmtDays(0.4)).toBe(`0.4${NBSP}d`)
    expect(fmtDays(null)).toBe('—')
    expect(fmtDays(31, 0)).toBe(`31${NBSP}d`)
    expect(fmtMins(90)).toBe(`1.5${NBSP}h`)
    expect(fmtMins(45)).toBe(`45${NBSP}min`)
    expect(fmtMins(null)).toBe('—')
  })
  it('criticality bands', () => {
    expect(critBand(3)).toBe('minor')
    expect(critBand(6)).toBe('moderate')
    expect(critBand(8)).toBe('serious')
    expect(critBand(9)).toBe('severe')
    expect(critBand(null)).toBeNull()
    expect(critBandLabel('severe')).toBe('Severe 9–10')
  })
  it('date-only labels are day-first, month abbreviated', () => {
    expect(shortDate('2026-09-04')).toBe('4 Sep 2026')
  })
})
