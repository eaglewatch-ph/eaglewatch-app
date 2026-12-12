import { describe, it, expect } from 'vitest'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { eachDayPHT } from '@/lib/datetime/pht'
import { DAY_FINGERPRINT_VERSION, fingerprintDay, type DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import type { DayReviewRow } from '@/lib/sa-payroll/day-reviews-read'
import {
  checkDayReviews, dayLabel, dayReviewBlockedMessage, dayReviewSkipReason, dayReviewStates, nextUnreviewedDay,
} from '@/lib/sa-payroll/day-review-check'

const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary
const DAYS = ['2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04']
const VISIT = (findings: string): DayVisit => ({
  source: 'sp_mcdo', id: 'v1', workDate: '2026-05-02', storeId: 'det-x', storeName: 'X', guardName: null, arrivedAt: '2026-05-02T01:00:00Z', departedAt: null,
  travelMins: null, spentMins: 30, checks: {}, ratings: {}, findings, label: null,
})
const visits = (f: string) => new Map<string, DayVisit[]>([['2026-05-02', [VISIT(f)]]])
const tick = (day: string, by = 'me', v = visits('ok'), over: Partial<DayReviewRow> = {}): DayReviewRow => ({
  dmcId: 'dmc-1', workDate: day, reviewedBy: by, reviewedAt: '2026-05-03T05:00:00Z',
  dayFingerprint: fingerprintDay(SUMMARY, v.get(day) ?? [], day), dayFingerprintVersion: DAY_FINGERPRINT_VERSION, ...over,
})
const args = (reviews: DayReviewRow[], v = visits('ok')) => ({ reviews, approverUserId: 'me', summary: SUMMARY, visitsByDay: v, periodDays: DAYS })

describe('dayReviewStates / checkDayReviews', () => {
  it('every day ticked by me and current -> ok', () => {
    expect(checkDayReviews(args(DAYS.map((d) => tick(d))))).toEqual({ ok: true })
  })
  it('a day with no tick of mine is missing', () => {
    expect(checkDayReviews(args(DAYS.slice(0, 3).map((d) => tick(d))))).toEqual({ ok: false, missing: ['2026-05-04'], stale: [] })
  })
  it("ANOTHER admin's ticks never count (only the approver's own)", () => {
    const r = checkDayReviews(args(DAYS.map((d) => tick(d, 'someone-else'))))
    expect(r).toEqual({ ok: false, missing: DAYS, stale: [] })
  })
  it('a tick goes stale when the day data changed afterwards (an edited finding)', () => {
    const ticks = DAYS.map((d) => tick(d, 'me', visits('ok')))
    expect(checkDayReviews(args(ticks, visits('ok, but edited')))).toEqual({ ok: false, missing: [], stale: ['2026-05-02'] })
  })
  it('a tick stored under an older fingerprint VERSION reads stale', () => {
    const ticks = DAYS.map((d) => tick(d, 'me', visits('ok'), d === '2026-05-01' ? { dayFingerprintVersion: DAY_FINGERPRINT_VERSION - 1 } : {}))
    expect(checkDayReviews(args(ticks))).toEqual({ ok: false, missing: [], stale: ['2026-05-01'] })
  })
  it('missing and stale are reported together, in period order', () => {
    const ticks = [tick('2026-05-03'), tick('2026-05-02', 'me', visits('old'))]
    expect(checkDayReviews(args(ticks))).toEqual({ ok: false, missing: ['2026-05-01', '2026-05-04'], stale: ['2026-05-02'] })
  })
  it('a tick dated OUTSIDE the period never counts and cannot mask a missing in-period day', () => {
    const outside = [tick('2026-04-30'), tick('2026-05-05')]
    const ticks = [...DAYS.slice(0, 3).map((d) => tick(d)), ...outside]   // 3 of 4 in-period days + 2 strays: still one missing
    expect(checkDayReviews(args(ticks))).toEqual({ ok: false, missing: ['2026-05-04'], stale: [] })
    expect(checkDayReviews(args([...DAYS.map((d) => tick(d)), ...outside]))).toEqual({ ok: true })
    expect([...dayReviewStates(args(ticks)).keys()]).toEqual(DAYS)
  })
  it('dayReviewStates gives one state per period day', () => {
    const s = dayReviewStates(args([tick('2026-05-01'), tick('2026-05-02', 'me', visits('old'))]))
    expect([...s.entries()]).toEqual([['2026-05-01', 'current'], ['2026-05-02', 'stale'], ['2026-05-03', 'none'], ['2026-05-04', 'none']])
  })
})

describe('Review Focus: real period lengths', () => {
  it.each([
    ['2026-02-16', '2026-02-28', 13],
    ['2026-01-16', '2026-01-31', 16],
    ['2026-04-16', '2026-04-30', 15],
    ['2026-03-01', '2026-03-15', 15],
  ])('%s..%s has %i days and needs every one ticked', (start, end, n) => {
    const days = eachDayPHT(start, end)
    expect(days).toHaveLength(n)
    const all = days.map((d) => tick(d, 'me', new Map()))
    expect(checkDayReviews({ reviews: all, approverUserId: 'me', summary: SUMMARY, visitsByDay: new Map(), periodDays: days })).toEqual({ ok: true })
    expect(checkDayReviews({ reviews: all.slice(1), approverUserId: 'me', summary: SUMMARY, visitsByDay: new Map(), periodDays: days }))
      .toEqual({ ok: false, missing: [days[0]], stale: [] })
  })
})

describe('nextUnreviewedDay', () => {
  const states = (...s: Array<'current' | 'stale' | 'none'>) => new Map(DAYS.map((d, i) => [d, s[i]] as const))
  it('skips days with a current tick and returns the first later day that needs one', () => {
    expect(nextUnreviewedDay(states('current', 'current', 'none', 'current'), DAYS, '2026-05-01')).toBe('2026-05-03')
  })
  it('a stale day needs review too', () => {
    expect(nextUnreviewedDay(states('current', 'stale', 'current', 'current'), DAYS, '2026-05-01')).toBe('2026-05-02')
  })
  it('wraps to an earlier day when nothing is left after the current one', () => {
    expect(nextUnreviewedDay(states('none', 'current', 'current', 'current'), DAYS, '2026-05-03')).toBe('2026-05-01')
  })
  it('null when every day is current', () => {
    expect(nextUnreviewedDay(states('current', 'current', 'current', 'current'), DAYS, '2026-05-02')).toBeNull()
  })
})

describe('copy', () => {
  it('names the days', () => {
    expect(dayLabel('2026-05-03')).toBe('May 3')
    expect(dayReviewBlockedMessage(['2026-05-01', '2026-05-04'], ['2026-05-02'])).toBe(
      'Review every day first: 2 not reviewed, 1 changed since you ticked. Not reviewed: May 1, May 4. Changed since you ticked: May 2.')
    expect(dayReviewBlockedMessage(['2026-05-01'], [])).toBe('Review every day first: 1 not reviewed, 0 changed since you ticked. Not reviewed: May 1.')
    expect(dayReviewSkipReason(['2026-05-01'], ['2026-05-02'])).toBe('Review every day first — 1 not reviewed, 1 changed')
  })
})
