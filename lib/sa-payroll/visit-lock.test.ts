import { describe, it, expect, vi, beforeEach } from 'vitest'
import { visitLockFor, resolveVisitLock, loadVisitLock, visitLockForSa } from './visit-lock'
import type { LockRow } from './today-lock'

const TODAY = '2026-11-05'

type Period = { id: string; start_date: string; end_date: string; period_code: string | null }
const cur: Period = { id: 'p-cur', start_date: '2026-10-26', end_date: '2026-11-10', period_code: 'NOV-A' }
const prev: Period = { id: 'p-prev', start_date: '2026-10-11', end_date: '2026-10-25', period_code: 'OCT-B' }

const row = (period: Period, over: Partial<Pick<LockRow, 'submitted_at' | 'review_status'>> = {}): LockRow => ({
  payroll_period_id: period.id,
  submitted_at: '2026-11-01T01:00:00Z',
  review_status: 'pending',
  payroll_periods: { start_date: period.start_date, end_date: period.end_date, period_code: period.period_code },
  ...over,
})

describe('visitLockFor', () => {
  it('a pending, submitted DMC locks its dates as submitted', () => {
    expect(visitLockFor([row(cur)], '2026-11-03')).toEqual({ state: 'submitted', periodLabel: 'NOV-A', periodId: 'p-cur' })
  })

  it('an approved DMC locks as approved', () => {
    expect(visitLockFor([row(cur, { review_status: 'approved' })], '2026-11-03')).toEqual({ state: 'approved', periodLabel: 'NOV-A', periodId: 'p-cur' })
  })

  it('an approved DMC locks even with no submitted_at (the DMC rule, not the submit stamp)', () => {
    expect(visitLockFor([row(cur, { review_status: 'approved', submitted_at: null })], '2026-11-03')).toMatchObject({ state: 'approved' })
  })

  it('a denied DMC is NOT locked (unlike the sound-off settled rule)', () => {
    expect(visitLockFor([row(cur, { review_status: 'denied' })], '2026-11-03')).toEqual({ state: 'none' })
    expect(visitLockFor([row(cur, { review_status: 'denied', submitted_at: null })], '2026-11-03')).toEqual({ state: 'none' })
  })

  it('a draft (pending, never submitted) is not locked', () => {
    expect(visitLockFor([row(cur, { submitted_at: null })], '2026-11-03')).toEqual({ state: 'none' })
  })

  it('approved beats submitted across twin periods, in either order', () => {
    const twin = { ...cur, id: 'p-cur-b', period_code: 'ZZ-TWIN' }
    const a = visitLockFor([row(cur), row(twin, { review_status: 'approved' })], '2026-11-03')
    const b = visitLockFor([row(twin, { review_status: 'approved' }), row(cur)], '2026-11-03')
    expect(a).toEqual({ state: 'approved', periodLabel: 'ZZ-TWIN', periodId: 'p-cur-b' })
    expect(b).toEqual(a)
  })

  it('a locked twin locks the date even when the other twin is a draft', () => {
    const twin = { ...cur, id: 'p-cur-b' }
    expect(visitLockFor([row(twin, { submitted_at: null }), row(cur)], '2026-11-03')).toMatchObject({ state: 'submitted', periodId: 'p-cur' })
  })

  it('a date outside every period is none; other periods are ignored', () => {
    expect(visitLockFor([row(prev, { review_status: 'approved' })], '2026-11-03')).toEqual({ state: 'none' })
    expect(visitLockFor([], '2026-11-03')).toEqual({ state: 'none' })
  })

  it('both boundary dates are inside the period, the days beside them are not', () => {
    expect(visitLockFor([row(cur)], '2026-10-26')).toMatchObject({ state: 'submitted' })
    expect(visitLockFor([row(cur)], '2026-11-10')).toMatchObject({ state: 'submitted' })
    expect(visitLockFor([row(cur)], '2026-10-25')).toEqual({ state: 'none' })
    expect(visitLockFor([row(cur)], '2026-11-11')).toEqual({ state: 'none' })
  })

  it('a row with no embedded period is ignored; a codeless period is labelled by its dates', () => {
    expect(visitLockFor([{ ...row(cur), payroll_periods: null }], '2026-11-03')).toEqual({ state: 'none' })
    expect(visitLockFor([row({ ...cur, period_code: null })], '2026-11-03')).toMatchObject({ periodLabel: 'Oct 26, 2026 to Nov 10, 2026' })
  })
})

describe('resolveVisitLock', () => {
  it('no data is no banner; unknown stays unknown whatever the date; checked rows resolve by the typed date', () => {
    expect(resolveVisitLock(null, '2026-11-03')).toBeNull()
    expect(resolveVisitLock(undefined, '2026-11-03')).toBeNull()
    expect(resolveVisitLock({ state: 'unknown' }, '')).toEqual({ state: 'unknown' })
    expect(resolveVisitLock({ state: 'checked', rows: [row(cur)] }, '2026-11-03')).toMatchObject({ state: 'submitted' })
    expect(resolveVisitLock({ state: 'checked', rows: [row(cur)] }, '2026-10-20')).toEqual({ state: 'none' })
  })
})

// A chainable, awaitable stand-in for a PostgREST builder that records the filters it was given.
function sessionReturning(result: () => unknown, calls: [string, unknown[]][] = []) {
  const chain: Record<string, unknown> = {}
  const self = new Proxy(chain, {
    get: (_t, prop) => {
      if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => { try { return Promise.resolve(result()).then(res, rej) } catch (e) { return rej(e) } }
      return (...args: unknown[]) => { calls.push([String(prop), args]); return self }
    },
  })
  return { from: vi.fn((...a: unknown[]) => { calls.push(['from', a]); return self }) } as never
}

describe('loadVisitLock', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

  it('reads the SA\'s DMCs overlapping [today - 7, today] and keeps only the locked rows', async () => {
    const calls: [string, unknown[]][] = []
    const rows = [row(cur), row(prev, { review_status: 'denied' }), row(cur, { submitted_at: null })]
    const out = await loadVisitLock(sessionReturning(() => ({ data: rows, error: null }), calls), 'sa-1', TODAY)
    expect(out).toEqual({ state: 'checked', rows: [row(cur)] })
    expect(calls).toContainEqual(['from', ['sa_payroll_dmcs']])
    expect(calls).toContainEqual(['eq', ['sa_id', 'sa-1']])
    expect(calls).toContainEqual(['lte', ['payroll_periods.start_date', TODAY]])
    expect(calls).toContainEqual(['gte', ['payroll_periods.end_date', '2026-10-29']])
  })

  it('a failed read (error, status 0, thrown, or no rows array) is unknown, never "nothing locked"', async () => {
    expect(await loadVisitLock(sessionReturning(() => ({ data: null, error: { message: 'x' }, status: 500 })), 'sa-1', TODAY)).toEqual({ state: 'unknown' })
    expect(await loadVisitLock(sessionReturning(() => ({ data: null, error: null, status: 0 })), 'sa-1', TODAY)).toEqual({ state: 'unknown' })
    expect(await loadVisitLock(sessionReturning(() => { throw new Error('boom') }), 'sa-1', TODAY)).toEqual({ state: 'unknown' })
    expect(await loadVisitLock(sessionReturning(() => ({ data: null, error: null })), 'sa-1', TODAY)).toEqual({ state: 'unknown' })
  })

  it('logs constant messages only (no row data, no error text, no ids)', async () => {
    const spy = vi.spyOn(console, 'error')
    await loadVisitLock(sessionReturning(() => ({ data: null, error: { message: 'secret-detail' }, status: 500 })), 'sa-1', TODAY)
    await loadVisitLock(sessionReturning(() => { throw new Error('secret-detail') }), 'sa-1', TODAY)
    const logged = JSON.stringify(spy.mock.calls)
    expect(spy).toHaveBeenCalled()
    expect(logged).not.toContain('secret-detail')
    expect(logged).not.toContain('sa-1')
  })
})

describe('visitLockForSa', () => {
  it('a failed employee lookup is unknown and reads nothing; no SA record is no banner and reads nothing', async () => {
    const sb = sessionReturning(() => ({ data: [], error: null }))
    expect(await visitLockForSa(sb, { saId: null, lookupFailed: true }, TODAY)).toEqual({ state: 'unknown' })
    expect(await visitLockForSa(sb, { saId: null, lookupFailed: false }, TODAY)).toBeNull()
    expect((sb as unknown as { from: ReturnType<typeof vi.fn> }).from).not.toHaveBeenCalled()
  })

  it('an SA id loads the lock data', async () => {
    const out = await visitLockForSa(sessionReturning(() => ({ data: [row(cur)], error: null })), { saId: 'sa-1', lookupFailed: false }, TODAY)
    expect(out).toEqual({ state: 'checked', rows: [row(cur)] })
  })
})
