import { describe, it, expect } from 'vitest'
import { formatReviewerChange, isReviewerChange, resolveReviewerTime } from '@/lib/sa-payroll/corrections/reviewer-change'
import { REQUEST_INPUT_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'

const ASKED = '2026-05-05T12:00:00.000Z'   // 20:00 PHT
const SET = '2026-05-05T11:30:00.000Z'     // 19:30 PHT

describe('formatReviewerChange', () => {
  it('same Manila day: 24h HH:MM only, in the spec wording', () => {
    expect(formatReviewerChange({ proposedAt: ASKED, reviewerProposedAt: SET })).toBe('Approved with change: 19:30 (you asked 20:00)')
  })
  it('different Manila day: both sides carry the day, and midnight is 00:15 (never 24:15)', () => {
    expect(formatReviewerChange({ proposedAt: '2026-05-05T15:45:00.000Z', reviewerProposedAt: '2026-05-05T16:15:00.000Z' }))
      .toBe('Approved with change: May 6, 00:15 (you asked May 5, 23:45)')
  })
  it('null when the reviewer did not change the time', () => {
    expect(formatReviewerChange({ proposedAt: ASKED, reviewerProposedAt: null })).toBeNull()
  })
  it('null when the reviewer time is the SAME instant spelled differently (offset form, microseconds)', () => {
    expect(formatReviewerChange({ proposedAt: ASKED, reviewerProposedAt: '2026-05-05T20:00:00+08:00' })).toBeNull()
    expect(formatReviewerChange({ proposedAt: ASKED, reviewerProposedAt: '2026-05-05T12:00:00.000456Z' })).toBeNull()
  })
  it('one millisecond IS a change', () => {
    expect(formatReviewerChange({ proposedAt: ASKED, reviewerProposedAt: '2026-05-05T12:00:00.001Z' })).not.toBeNull()
  })
  it('proposedAt null (an untimed kind: trash / day-off) yields null, with or without a reviewer time, and never throws', () => {
    expect(formatReviewerChange({ proposedAt: null, reviewerProposedAt: SET })).toBeNull()
    expect(formatReviewerChange({ proposedAt: null, reviewerProposedAt: null })).toBeNull()
  })
  it('an unreadable instant yields null and never throws', () => {
    expect(formatReviewerChange({ proposedAt: 'garbage', reviewerProposedAt: SET })).toBeNull()
    expect(formatReviewerChange({ proposedAt: ASKED, reviewerProposedAt: 'garbage' })).toBeNull()
  })
})

describe('isReviewerChange', () => {
  it('needs both instants and a real difference', () => {
    expect(isReviewerChange({ proposedAt: ASKED, reviewerProposedAt: SET })).toBe(true)
    expect(isReviewerChange({ proposedAt: null, reviewerProposedAt: SET })).toBe(false)
    expect(isReviewerChange({ proposedAt: ASKED, reviewerProposedAt: null })).toBe(false)
    expect(isReviewerChange({ proposedAt: ASKED, reviewerProposedAt: ASKED })).toBe(false)
  })
})

describe('resolveReviewerTime (the server-side reading of the reviewer\'s Manila-local input)', () => {
  const row = { proposed_at: '2026-05-05T11:00:00+00:00' }   // 19:00 PHT
  it.each([[undefined], [null], ['']])('%s -> no adjustment', (local) => {
    expect(resolveReviewerTime(row, local)).toEqual({ ok: true, reviewerProposedAt: null })
  })
  it('the SAME minute as the SA asked is NOT an adjustment (the reviewer re-typed it)', () => {
    expect(resolveReviewerTime(row, '2026-05-05T19:00')).toEqual({ ok: true, reviewerProposedAt: null })
  })
  it('a different minute is converted with phtLocalToIso (Manila wall clock, not UTC)', () => {
    expect(resolveReviewerTime(row, '2026-05-05T19:30')).toEqual({ ok: true, reviewerProposedAt: '2026-05-05T11:30:00.000Z' })
  })
  it('a request stored with seconds: the minute-precision input is a change (the UI only sends the field when it differs from its prefill)', () => {
    expect(resolveReviewerTime({ proposed_at: '2026-05-05T11:00:30.000Z' }, '2026-05-05T19:00')).toEqual({ ok: true, reviewerProposedAt: '2026-05-05T11:00:00.000Z' })
  })
  it.each([['not a date'], ['2026-13-45T99:99'], [5], [{}]])('%j -> timeInvalid', (local) => {
    expect(resolveReviewerTime(row, local)).toEqual({ ok: false, error: REQUEST_INPUT_ERRORS.timeInvalid })
  })
  it('a kind with no time (trash / day-off: proposed_at null) refuses ANY time but accepts none', () => {
    expect(resolveReviewerTime({ proposed_at: null }, '2026-05-05T19:30')).toEqual({ ok: false, error: REQUEST_INPUT_ERRORS.timeNotAllowed })
    expect(resolveReviewerTime({ proposed_at: null }, undefined)).toEqual({ ok: true, reviewerProposedAt: null })
  })
})
