// lib/experience/backfill.test.ts
import { describe, expect, it } from 'vitest'
import { validateStintDates, validateExitStartDate, stintYears } from './backfill'

describe('validateStintDates', () => {
  const base = { start: '2015-03-01', end: '2019-06-30', today: '2026-08-05', currentStintStart: '2026-02-10' }

  it('accepts a stint fully before the current stint', () => {
    expect(validateStintDates(base)).toEqual({ ok: true })
  })
  it('rejects start after end', () => {
    const r = validateStintDates({ ...base, start: '2019-07-01' })
    expect(r.ok).toBe(false)
  })
  it('rejects end in the future', () => {
    const r = validateStintDates({ ...base, end: '2027-01-01' })
    expect(r.ok).toBe(false)
  })
  it('rejects end on/after the current stint start', () => {
    expect(validateStintDates({ ...base, end: '2026-02-10' }).ok).toBe(false)
    expect(validateStintDates({ ...base, end: '2026-03-01' }).ok).toBe(false)
  })
  it('tolerates unknown current stint start (null) — only the other rules apply', () => {
    expect(validateStintDates({ ...base, currentStintStart: null })).toEqual({ ok: true })
  })
  it('rejects malformed dates', () => {
    expect(validateStintDates({ ...base, start: '2015-3-1' }).ok).toBe(false)
    expect(validateStintDates({ ...base, end: 'not-a-date' }).ok).toBe(false)
  })
})

describe('validateExitStartDate', () => {
  const base = { start: '2024-01-15', exitDate: '2026-07-21', today: '2026-08-06' }

  it('accepts a start before the exit date', () => {
    expect(validateExitStartDate(base)).toEqual({ ok: true })
  })
  it('accepts a same-day start (one-day stint)', () => {
    expect(validateExitStartDate({ ...base, start: '2026-07-21' })).toEqual({ ok: true })
  })
  it('rejects a start after the exit date', () => {
    expect(validateExitStartDate({ ...base, start: '2026-07-22' }).ok).toBe(false)
  })
  it('rejects a future start', () => {
    expect(validateExitStartDate({ ...base, start: '2026-09-01', exitDate: '2026-09-30' }).ok).toBe(false)
  })
  it('rejects when the episode has no exit date to bound against', () => {
    expect(validateExitStartDate({ ...base, exitDate: null }).ok).toBe(false)
  })
  it('rejects malformed dates', () => {
    expect(validateExitStartDate({ ...base, start: '2024-1-5' }).ok).toBe(false)
    expect(validateExitStartDate({ ...base, start: 'not-a-date' }).ok).toBe(false)
  })
  it('treats the 2026-05-27 bulk-close placeholder as a real upper bound', () => {
    // A stint cannot have started after the day its closure was recorded, even
    // when that day is the placeholder rather than the true exit date.
    expect(validateExitStartDate({ ...base, exitDate: '2026-05-27', start: '2026-05-26' })).toEqual({ ok: true })
    expect(validateExitStartDate({ ...base, exitDate: '2026-05-27', start: '2026-05-28' }).ok).toBe(false)
  })
})

describe('stintYears', () => {
  it('is inclusive of both endpoints', () => {
    // 2015-01-01..2015-12-31 = 365 days -> 365/365.25 years
    expect(stintYears('2015-01-01', '2015-12-31')).toBeCloseTo(365 / 365.25, 5)
  })
  it('one-day stint counts one day', () => {
    expect(stintYears('2020-05-05', '2020-05-05')).toBeCloseTo(1 / 365.25, 5)
  })
})
