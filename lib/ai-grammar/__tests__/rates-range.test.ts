import { describe, it, expect } from 'vitest'
import { ratesRangeFor, MAX_RATE_RANGE_DAYS, approvedRatesWindow, APPROVED_RATES_MONTHS } from '../rates-range'
import { addDaysPHT, addMonthsPHT } from '@/lib/datetime/pht'

describe('ratesRangeFor — inclusive `to` becomes an exclusive upper bound', () => {
  it('a one-day range', () => {
    expect(ratesRangeFor('2026-09-01', '2026-09-01')).toEqual({ kind: 'ok', range: { from: '2026-09-01', toExclusive: '2026-09-02' } })
  })
  it('month end rolls into the next month', () => {
    expect(ratesRangeFor('2026-09-01', '2026-09-30')).toMatchObject({ kind: 'ok', range: { toExclusive: '2026-10-01' } })
  })
  it('exactly 400 inclusive days is allowed, 401 is "too long"', () => {
    const from = '2026-01-01'
    expect(ratesRangeFor(from, addDaysPHT(from, MAX_RATE_RANGE_DAYS - 1))).toMatchObject({ kind: 'ok' })
    expect(ratesRangeFor(from, addDaysPHT(from, MAX_RATE_RANGE_DAYS))).toEqual({ kind: 'too_long' })
  })
  it('to before from, blanks and junk are invalid (no request)', () => {
    expect(ratesRangeFor('2026-09-02', '2026-09-01')).toEqual({ kind: 'invalid' })
    expect(ratesRangeFor('', '2026-09-01')).toEqual({ kind: 'invalid' })
    expect(ratesRangeFor('2026-09-01', 'soon')).toEqual({ kind: 'invalid' })
  })
  it('an impossible calendar day is invalid, not silently rolled over', () => {
    expect(ratesRangeFor('2026-02-31', '2026-03-05')).toEqual({ kind: 'invalid' })
    expect(ratesRangeFor('2026-02-01', '2026-02-30')).toEqual({ kind: 'invalid' })
    expect(ratesRangeFor('2026-13-01', '2026-13-02')).toEqual({ kind: 'invalid' })
  })
})

// ─── approvedRatesWindow (U2): the Approved UIRs page filters by APPROVAL date, the rates by INCIDENT date ───
describe('approvedRatesWindow', () => {
  const today = '2026-11-03'
  it('neither bound ⇒ the six-month default ending today', () => {
    expect(approvedRatesWindow({}, today)).toEqual({ from: '2026-05-03', to: today })
    expect(APPROVED_RATES_MONTHS).toBe(6)
  })
  it('both bounds pass through untouched', () => {
    expect(approvedRatesWindow({ from: '2026-01-01', to: '2026-02-15' }, today)).toEqual({ from: '2026-01-01', to: '2026-02-15' })
  })
  // MUTATION: keep from = today − 6mo for a to-only filter -> red (an older `to` becomes from > to, i.e. invalid, hiding the columns).
  it('only `to` ⇒ from is six months BEFORE that `to`, so an old `to` still gives a valid window', () => {
    const w = approvedRatesWindow({ to: '2025-12-15' }, today)
    expect(w).toEqual({ from: addMonthsPHT('2025-12-15', -6), to: '2025-12-15' })
    expect(w.from).toBe('2025-06-15')
    expect(ratesRangeFor(w.from, w.to)).toMatchObject({ kind: 'ok' })
  })
  it('only `from` ⇒ to = from + six months, never later than today', () => {
    expect(approvedRatesWindow({ from: '2026-01-15' }, today)).toEqual({ from: '2026-01-15', to: '2026-07-15' })
    expect(approvedRatesWindow({ from: '2026-09-01' }, today)).toEqual({ from: '2026-09-01', to: today })
  })
  it('a from in the future gives an invalid window (no request)', () => {
    const w = approvedRatesWindow({ from: '2027-01-01' }, today)
    expect(ratesRangeFor(w.from, w.to)).toEqual({ kind: 'invalid' })
  })
  // MUTATION: remove the validity guard in approvedRatesWindow -> junk `to` / `from` throws RangeError (red).
  it('a junk or impossible bound never throws: the bounds come back as given and ratesRangeFor says invalid', () => {
    for (const bad of ['garbage', '2026-13-45', '2026-02-31', '26-1-1']) {
      expect(() => approvedRatesWindow({ to: bad }, today)).not.toThrow()
      expect(approvedRatesWindow({ to: bad }, today)).toEqual({ from: '', to: bad })
      expect(() => approvedRatesWindow({ from: bad }, today)).not.toThrow()
      expect(approvedRatesWindow({ from: bad }, today)).toEqual({ from: bad, to: '' })
      const w = approvedRatesWindow({ from: bad, to: '2026-09-01' }, today)
      expect(w).toEqual({ from: bad, to: '2026-09-01' })
      expect(ratesRangeFor(w.from, w.to)).toEqual({ kind: 'invalid' })
    }
    const w = approvedRatesWindow({ to: '2026-02-31' }, today)
    expect(ratesRangeFor(w.from, w.to)).toEqual({ kind: 'invalid' })
  })
  it('both bounds over 400 days ⇒ too_long (the caller shows the note, rows still render)', () => {
    const w = approvedRatesWindow({ from: '2025-01-01', to: '2026-09-30' }, today)
    expect(ratesRangeFor(w.from, w.to)).toEqual({ kind: 'too_long' })
  })
})
