import { describe, expect, it } from 'vitest'
import { formatStatValue, roundHalfUp } from './format'

describe('formatStatValue — estimated values (D8)', () => {
  it('shows ≈ and one decimal', () => {
    expect(formatStatValue(6.8, { hasEstimate: true })).toBe('≈6.8')
    expect(formatStatValue(6.84, { hasEstimate: true })).toBe('≈6.8')
  })

  it('drops a trailing .0', () => {
    expect(formatStatValue(7, { hasEstimate: true })).toBe('≈7')
    expect(formatStatValue(6.96, { hasEstimate: true })).toBe('≈7')
  })

  it('rounds half up on the 4-decimal value, not through float noise', () => {
    expect(formatStatValue(6.75, { hasEstimate: true })).toBe('≈6.8')
    expect(formatStatValue(0.05, { hasEstimate: true })).toBe('≈0.1')
    expect(formatStatValue(2.45, { hasEstimate: true })).toBe('≈2.5')
  })

  it('handles negatives (a net) with the ≈ in front and half away from zero', () => {
    expect(formatStatValue(-3.2, { hasEstimate: true })).toBe('≈-3.2')
    expect(formatStatValue(-3.25, { hasEstimate: true })).toBe('≈-3.3')
    expect(formatStatValue(-163, { hasEstimate: true })).toBe('≈-163')
  })

  it('never prints a negative zero', () => {
    expect(formatStatValue(-0.04, { hasEstimate: true })).toBe('≈0')
    expect(formatStatValue(0, { hasEstimate: true })).toBe('≈0')
  })

  it('a flagged 0 is still ≈ (cancelling estimates), the flag decides — not the sign of estimated', () => {
    expect(formatStatValue(0, { hasEstimate: true, estimated: 0 })).toBe('≈0')
    expect(formatStatValue(0, { hasEstimate: false, estimated: 0 })).toBe('0')
  })

  it('puts the ≈ before a prefix and keeps the suffix', () => {
    expect(formatStatValue(12.5, { hasEstimate: true, prefix: '₱' })).toBe('≈₱12.5')
    expect(formatStatValue(12.5, { hasEstimate: true, suffix: '%' })).toBe('≈12.5%')
  })

  it('groups thousands only in the locale style', () => {
    expect(formatStatValue(1234.56, { hasEstimate: true, style: 'locale', locale: 'en-PH' })).toBe('≈1,234.6')
    expect(formatStatValue(1234.56, { hasEstimate: true })).toBe('≈1234.6')
  })
})

describe('formatStatValue — exact values keep each surface\'s formatting', () => {
  it('plain: String(v) — a 2.25 reliever ratio keeps its decimals', () => {
    expect(formatStatValue(2.25)).toBe('2.25')
    expect(formatStatValue(901)).toBe('901')
    expect(formatStatValue(0)).toBe('0')
  })

  it('report: integers as is, otherwise two decimals (the Daily Report)', () => {
    expect(formatStatValue(5, { style: 'report' })).toBe('5')
    expect(formatStatValue(2.25, { style: 'report' })).toBe('2.25')
    expect(formatStatValue(1.5, { style: 'report' })).toBe('1.50')
  })

  it('locale: grouping with up to 2 decimals, with prefix/suffix (the KPI table)', () => {
    expect(formatStatValue(1017300, { style: 'locale', locale: 'en-PH', prefix: '₱' })).toBe('₱1,017,300')
    expect(formatStatValue(19, { style: 'locale', locale: 'en-PH', suffix: '%' })).toBe('19%')
    expect(formatStatValue(2.256, { style: 'locale', locale: 'en-PH' })).toBe('2.26')
    expect(formatStatValue(2.256, { style: 'locale', locale: 'en-PH', maximumFractionDigits: 0 })).toBe('2')
  })

  it('an absent value reads as a dash (or the caller\'s text)', () => {
    expect(formatStatValue(null)).toBe('—')
    expect(formatStatValue(undefined, { nullText: 'n/a' })).toBe('n/a')
    expect(formatStatValue(null, { hasEstimate: true })).toBe('—')
  })
})

describe('roundHalfUp', () => {
  it('is half away from zero and stable on the classic float traps', () => {
    expect(roundHalfUp(1.005, 2)).toBe(1.01)
    expect(roundHalfUp(-1.005, 2)).toBe(-1.01)
    expect(roundHalfUp(0.25, 1)).toBe(0.3)
  })
})
