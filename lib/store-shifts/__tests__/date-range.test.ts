import { describe, it, expect } from 'vitest'
import {
  normalizeRange, defaultRange, presetRange, matchingPreset, applyRangeParams,
  enumerateDates, formatShortDatePHT, formatRangeLabel, isIsoDate, normalizeAsOf, asOfFromSearchParams, AS_OF_PARAM,
} from '../date-range'
import { phtDateOf } from '@/lib/datetime/pht'

const B = { earliest: '2026-07-01', today: '2026-10-05' }

describe('normalizeRange', () => {
  it('missing params → last 30 days ending today, not adjusted', () => {
    expect(normalizeRange(undefined, undefined, B)).toEqual({ from: '2026-09-06', to: '2026-10-05', adjusted: false, clampedToEarliest: false })
  })
  it('valid in-range request passes through', () => {
    expect(normalizeRange('2026-09-01', '2026-09-30', B)).toEqual({ from: '2026-09-01', to: '2026-09-30', adjusted: false, clampedToEarliest: false })
  })
  it('inverted range is swapped and flagged', () => {
    expect(normalizeRange('2026-10-01', '2026-09-01', B)).toMatchObject({ from: '2026-09-01', to: '2026-10-01', adjusted: true })
  })
  it('range wholly in the future collapses to [today, today]', () => {
    expect(normalizeRange('2026-11-01', '2026-11-10', B)).toMatchObject({ from: '2026-10-05', to: '2026-10-05', adjusted: true })
  })
  it('range wholly before history collapses to [earliest, earliest]', () => {
    expect(normalizeRange('2026-01-01', '2026-02-01', B)).toMatchObject({ from: '2026-07-01', to: '2026-07-01', adjusted: true, clampedToEarliest: true })
  })
  it('invalid strings fall back to the defaults and are flagged', () => {
    expect(normalizeRange('abc', '2026-13-40', B)).toMatchObject({ from: '2026-09-06', to: '2026-10-05', adjusted: true })
    expect(isIsoDate('2026-02-30')).toBe(false)
  })
  it('default "from" before the first snapshot clamps to earliest (noted, not "adjusted")', () => {
    expect(normalizeRange(undefined, undefined, { earliest: '2026-10-01', today: '2026-10-05' }))
      .toEqual({ from: '2026-10-01', to: '2026-10-05', adjusted: false, clampedToEarliest: true })
  })
  it('no history at all → [today, today]', () => {
    expect(normalizeRange('2026-09-01', '2026-09-30', { earliest: null, today: '2026-10-05' }))
      .toMatchObject({ from: '2026-10-05', to: '2026-10-05' })
  })
})

describe('defaults, presets, params', () => {
  it('default range crosses a year boundary', () => {
    expect(defaultRange('2026-01-01')).toEqual({ from: '2025-12-03', to: '2026-01-01' })
  })
  it('presets are inclusive of today and clamp to earliest', () => {
    expect(presetRange('7d', B)).toEqual({ from: '2026-09-29', to: '2026-10-05' })
    expect(presetRange('all', B)).toEqual({ from: '2026-07-01', to: '2026-10-05' })
    expect(presetRange('90d', { earliest: '2026-09-01', today: '2026-10-05' })).toEqual({ from: '2026-09-01', to: '2026-10-05' })
    expect(matchingPreset({ from: '2026-09-29', to: '2026-10-05' }, B)).toBe('7d')
    expect(matchingPreset({ from: '2026-09-28', to: '2026-10-05' }, B)).toBeNull()
  })
  it('the default range writes no params; anything else writes both', () => {
    const sp = new URLSearchParams('from=x&to=y&sa=Z')
    applyRangeParams(sp, defaultRange('2026-10-05'), B)
    expect(sp.toString()).toBe('sa=Z')
    applyRangeParams(sp, { from: '2026-09-01', to: '2026-09-30' }, B)
    expect(sp.get('from')).toBe('2026-09-01')
    expect(sp.get('to')).toBe('2026-09-30')
  })
  it('short history: the clamped default is "30d" and writes no params', () => {
    const short = { earliest: '2026-10-01', today: '2026-10-05' }
    const eff = { from: '2026-10-01', to: '2026-10-05' }
    expect(matchingPreset(eff, short)).toBe('30d')
    const sp = new URLSearchParams('from=x&to=y&sa=Z')
    applyRangeParams(sp, eff, short)
    expect(sp.toString()).toBe('sa=Z')
  })
  it('isIsoDate rejects non-strings (Next can deliver string[])', () => {
    expect(isIsoDate(['2026-10-01'] as unknown as string)).toBe(false)
  })
  it('PHT midnight boundary: 15:59:59Z is still the 4th, 16:00Z is the 5th', () => {
    expect(phtDateOf('2026-10-04T15:59:59Z')).toBe('2026-10-04')
    expect(phtDateOf('2026-10-04T16:00:00Z')).toBe('2026-10-05')
  })
})

describe('labels + enumeration', () => {
  it('enumerates inclusive dates', () => {
    expect(enumerateDates('2026-09-29', '2026-10-02')).toEqual(['2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02'])
    expect(enumerateDates('2026-10-02', '2026-10-01')).toEqual([])
  })
  it('short and range labels', () => {
    expect(formatShortDatePHT('2026-10-04')).toBe('Oct 4')
    expect(formatRangeLabel('2026-09-05', '2026-10-05')).toBe('Sep 5 – Oct 5, 2026')
    expect(formatRangeLabel('2025-12-20', '2026-01-05')).toBe('Dec 20, 2025 – Jan 5, 2026')
  })
})

describe('normalizeAsOf', () => {
  const today = '2026-10-05'
  it('exports the URL key', () => { expect(AS_OF_PARAM).toBe('asof') })
  it('missing / empty → today, not adjusted', () => {
    expect(normalizeAsOf(undefined, today)).toEqual({ date: today, isToday: true, adjusted: false })
    expect(normalizeAsOf(null, today)).toEqual({ date: today, isToday: true, adjusted: false })
    expect(normalizeAsOf('', today)).toEqual({ date: today, isToday: true, adjusted: false })
  })
  it('invalid → today, adjusted', () => {
    expect(normalizeAsOf('abc', today)).toEqual({ date: today, isToday: true, adjusted: true })
    expect(normalizeAsOf('2026-02-30', today)).toEqual({ date: today, isToday: true, adjusted: true })
  })
  it('a string[] (a repeated ?asof=) is invalid → today, adjusted', () => {
    expect(normalizeAsOf(['2026-09-01', '2026-09-02'], today)).toEqual({ date: today, isToday: true, adjusted: true })
  })
  it('a future date is pulled back to today, adjusted', () => {
    expect(normalizeAsOf('2026-10-06', today)).toEqual({ date: today, isToday: true, adjusted: true })
  })
  it('today itself is accepted, not adjusted', () => {
    expect(normalizeAsOf(today, today)).toEqual({ date: today, isToday: true, adjusted: false })
  })
  it('any past date is accepted (no lower bound)', () => {
    expect(normalizeAsOf('2026-09-01', today)).toEqual({ date: '2026-09-01', isToday: false, adjusted: false })
    expect(normalizeAsOf('2019-01-01', today)).toEqual({ date: '2019-01-01', isToday: false, adjusted: false })
  })
})

describe('asOfFromSearchParams (PDF routes)', () => {
  const today = '2026-10-05'
  it('absent → today, not adjusted', () => {
    expect(asOfFromSearchParams(new URLSearchParams(''), today)).toEqual({ date: today, isToday: true, adjusted: false })
  })
  it('single → that date', () => {
    expect(asOfFromSearchParams(new URLSearchParams('asof=2026-09-01'), today)).toEqual({ date: '2026-09-01', isToday: false, adjusted: false })
  })
  it('repeated key → today, adjusted — same as the page', () => {
    const sp = new URLSearchParams('asof=2026-09-01&asof=2026-09-02')
    expect(asOfFromSearchParams(sp, today)).toEqual(normalizeAsOf(['2026-09-01', '2026-09-02'], today))
    expect(asOfFromSearchParams(sp, today).adjusted).toBe(true)
  })
})
it('normalizeAsOf unwraps a one-element array', () => {
  expect(normalizeAsOf(['2026-09-01'], '2026-10-05')).toEqual({ date: '2026-09-01', isToday: false, adjusted: false })
})
