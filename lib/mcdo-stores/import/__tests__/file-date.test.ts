import { describe, it, expect } from 'vitest'
import { dateFromFileName, plausibleInstant, resolveFileSaved, isOlderThanLive, compareWithLive } from '../file-date'

const NOW = Date.parse('2026-11-12T04:00:00Z')

describe('dateFromFileName', () => {
  it.each([
    ['Org Chart 2026-09-15.xlsx', '2026-09-15T12:00:00.000Z'],
    ['Org_Chart_2026_09_15.xlsx', '2026-09-15T12:00:00.000Z'],
    ['stores 20260915.csv', '2026-09-15T12:00:00.000Z'],
    ['chart 15 September 2026.xlsx', '2026-09-15T12:00:00.000Z'],
    ['chart 5th Sep 2026.xlsx', '2026-09-05T12:00:00.000Z'],
    ['chart September 15, 2026.xlsx', '2026-09-15T12:00:00.000Z'],
    // a month and year only: the LAST day of the month
    ['Consolidated Org Chart as of May 2026.xlsx', '2026-05-31T12:00:00.000Z'],
    ['September 2026.xlsx', '2026-09-30T12:00:00.000Z'],
    ['org-chart-feb-2028.xlsx', '2028-02-29T12:00:00.000Z'],
  ])('%s', (name, expected) => expect(dateFromFileName(name)).toBe(expected))

  it.each([
    'Consolidated Org Chart as of May.xlsx', // no year
    'stores-export.csv',
    'chart 2026-02-30.xlsx', // not a real day
    'chart 2026-13-01.xlsx',
    'mayflower stores.xlsx', // "may" inside a word is not a month
    'v1999-12-31.xlsx', // before 2000
    '',
  ])('unknown: %s', (name) => expect(dateFromFileName(name)).toBeNull())
})

describe('plausibleInstant', () => {
  it('accepts a past date, a ms epoch string and a number', () => {
    expect(plausibleInstant(new Date('2026-09-15T01:00:00Z'), NOW)).toBe('2026-09-15T01:00:00.000Z')
    expect(plausibleInstant(String(Date.parse('2026-09-15T01:00:00Z')), NOW)).toBe('2026-09-15T01:00:00.000Z')
    expect(plausibleInstant(Date.parse('2026-09-15T01:00:00Z'), NOW)).toBe('2026-09-15T01:00:00.000Z')
  })
  it('rejects junk, empty, ancient and future-beyond-a-day values', () => {
    for (const v of [NaN, 'abc', '', null, undefined, new Date('invalid'), Date.UTC(1999, 0, 1), NOW + 2 * 24 * 3600 * 1000]) expect(plausibleInstant(v, NOW)).toBeNull()
  })
  it('allows up to a day ahead (clock skew)', () => {
    expect(plausibleInstant(NOW + 3600 * 1000, NOW)).not.toBeNull()
  })
})

describe('resolveFileSaved', () => {
  const wb = new Date('2026-09-01T02:00:00Z')
  it('prefers the workbook, then the browser, then the file name', () => {
    expect(resolveFileSaved({ workbookDate: wb, browserModified: '1788000000000', fileName: 'x 2026-08-01.xlsx', nowMs: NOW })).toEqual({ fileSavedAt: wb.toISOString(), basis: 'workbook' })
    expect(resolveFileSaved({ browserModified: String(Date.parse('2026-09-02T00:00:00Z')), fileName: 'x 2026-08-01.xlsx', nowMs: NOW })).toEqual({ fileSavedAt: '2026-09-02T00:00:00.000Z', basis: 'browser' })
    expect(resolveFileSaved({ browserModified: 'junk', fileName: 'x 2026-08-01.xlsx', nowMs: NOW })).toEqual({ fileSavedAt: '2026-08-01T12:00:00.000Z', basis: 'file-name' })
  })
  it('a workbook date in the future falls through; nothing at all is unknown', () => {
    expect(resolveFileSaved({ workbookDate: new Date('2030-01-01'), fileName: 'x.csv', nowMs: NOW })).toBeNull()
  })
})

describe('isOlderThanLive / compareWithLive', () => {
  const file = (iso: string, basis: 'workbook' | 'file-name' = 'workbook') => ({ fileSavedAt: iso, basis })
  it('compares instants strictly', () => {
    expect(isOlderThanLive(file('2026-09-01T00:00:00Z'), { at: '2026-09-02T00:00:00Z' })).toBe(true)
    expect(isOlderThanLive(file('2026-09-02T00:00:00Z'), { at: '2026-09-02T00:00:00Z' })).toBe(false)
    expect(isOlderThanLive(file('2026-09-03T00:00:00Z'), { at: '2026-09-02T00:00:00Z' })).toBe(false)
  })
  it('a name-dated file is only older when its PHT day is earlier', () => {
    expect(isOlderThanLive(file('2026-09-15T12:00:00Z', 'file-name'), { at: '2026-09-15T01:00:00Z' })).toBe(false)
    expect(isOlderThanLive(file('2026-09-14T12:00:00Z', 'file-name'), { at: '2026-09-15T01:00:00Z' })).toBe(true)
  })
  it('names the newer of the two live candidates; none older means no warning; unknown file means none', () => {
    const f = file('2026-09-01T00:00:00Z')
    expect(compareWithLive(f, { at: '2026-09-05T00:00:00Z' }, { at: '2026-09-10T00:00:00Z' })).toEqual({ fileSavedAt: f.fileSavedAt, basis: 'workbook', liveAsOf: '2026-09-10T00:00:00Z', liveBasis: 'manual-edit' })
    expect(compareWithLive(f, { at: '2026-09-05T00:00:00Z' }, null)).toMatchObject({ liveBasis: 'import', liveAsOf: '2026-09-05T00:00:00Z' })
    expect(compareWithLive(f, { at: '2026-08-05T00:00:00Z' }, { at: '2026-08-06T00:00:00Z' })).toBeNull()
    expect(compareWithLive(f, null, null)).toBeNull()
    expect(compareWithLive(null, { at: '2026-09-05T00:00:00Z' }, null)).toBeNull()
  })
})

describe('a month-only file name in the current month (#2259)', () => {
  const NOW_ = Date.parse('2026-11-12T04:00:00Z') // 12 Nov PHT
  it('resolves to today instead of the (future) last day of the month', () => {
    expect(dateFromFileName('Org Chart as of November 2026.xlsx', NOW_)).toBe('2026-11-12T12:00:00.000Z')
    expect(resolveFileSaved({ fileName: 'Org Chart as of November 2026.xlsx', nowMs: NOW_ })).toEqual({ fileSavedAt: '2026-11-12T12:00:00.000Z', basis: 'file-name' })
  })
  it('keeps the last day for a past month, and a later month stays implausible', () => {
    expect(dateFromFileName('Org Chart as of October 2026.xlsx', NOW_)).toBe('2026-10-31T12:00:00.000Z')
    expect(resolveFileSaved({ fileName: 'Org Chart as of December 2026.xlsx', nowMs: NOW_ })).toBeNull()
  })
  it('the older-file warning still fires against live data from a later day', () => {
    const file = resolveFileSaved({ fileName: 'as of November 2026.xlsx', nowMs: NOW_ })!
    expect(compareWithLive(file, { at: '2026-11-20T00:00:00Z' }, null)).not.toBeNull()
    expect(compareWithLive(file, { at: '2026-11-05T00:00:00Z' }, null)).toBeNull()
  })
})
