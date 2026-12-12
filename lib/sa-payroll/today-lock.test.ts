import { describe, it, expect, vi, beforeEach } from 'vitest'

const hasAdminClient = vi.fn()
const rpc = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => hasAdminClient(),
  createAdminClient: () => ({ rpc: (...a: unknown[]) => rpc(...a) }),
}))

import { todayLockFrom, loadTodayLock, type LockRow } from './today-lock'

const TODAY = '2026-11-05'
const NOW = Date.parse('2026-11-05T02:00:00Z') // 10:00 PHT on TODAY

// Window containing TODAY, and the one before it.
type Period = { id: string; start_date: string; end_date: string; period_code: string | null }
const cur: Period = { id: 'p-cur', start_date: '2026-10-26', end_date: '2026-11-10', period_code: 'NOV-A' }
const prev: Period = { id: 'p-prev', start_date: '2026-10-11', end_date: '2026-10-25', period_code: 'OCT-B' }
const later: Period = { id: 'p-later', start_date: '2026-11-11', end_date: '2026-11-25', period_code: null }

const row = (
  period: Period,
  over: Partial<Pick<LockRow, 'submitted_at' | 'review_status'>> = {},
): LockRow => ({
  payroll_period_id: period.id,
  submitted_at: '2026-11-01T01:00:00Z',
  review_status: 'pending',
  payroll_periods: { start_date: period.start_date, end_date: period.end_date, period_code: period.period_code },
  ...over,
})

describe('todayLockFrom', () => {
  it('no rows is open', () => {
    expect(todayLockFrom([], TODAY, null)).toEqual({ state: 'open' })
  })

  it('a submitted, still pending row whose window holds today is pending (reason today)', () => {
    expect(todayLockFrom([row(cur)], TODAY, null)).toEqual({ state: 'pending', reason: 'today', periodLabel: 'NOV-A', periodId: 'p-cur' })
  })

  it('a reviewed row is decided, even with no submitted_at', () => {
    expect(todayLockFrom([row(cur, { review_status: 'approved' })], TODAY, null)).toMatchObject({ state: 'decided', reason: 'today', periodLabel: 'NOV-A' })
    expect(todayLockFrom([row(cur, { submitted_at: null, review_status: 'returned' })], TODAY, null)).toMatchObject({ state: 'decided' })
  })

  it('a row that is neither submitted nor decided does not count', () => {
    expect(todayLockFrom([row(cur, { submitted_at: null, review_status: 'pending' })], TODAY, null)).toEqual({ state: 'open' })
  })

  it('a decided twin beats a pending twin of the same window, in either order', () => {
    const decidedTwin = { ...cur, id: 'p-cur-b' }
    const a = todayLockFrom([row(cur), row(decidedTwin, { review_status: 'approved' })], TODAY, null)
    const b = todayLockFrom([row(decidedTwin, { review_status: 'approved' }), row(cur)], TODAY, null)
    expect(a).toMatchObject({ state: 'decided', periodId: 'p-cur-b' })
    expect(b).toEqual(a)
  })

  it('rows of other windows are ignored', () => {
    expect(todayLockFrom([row(prev), row(later, { review_status: 'approved' })], TODAY, null)).toEqual({ state: 'open' })
  })

  it('both ends of the window are inside it', () => {
    expect(todayLockFrom([row(cur)], '2026-10-26', null)).toMatchObject({ state: 'pending' })
    expect(todayLockFrom([row(cur)], '2026-11-10', null)).toMatchObject({ state: 'pending' })
    expect(todayLockFrom([row(cur)], '2026-10-25', null)).toEqual({ state: 'open' })
    expect(todayLockFrom([row(cur)], '2026-11-11', null)).toEqual({ state: 'open' })
  })

  it('a row with no embedded period is ignored', () => {
    expect(todayLockFrom([{ ...row(cur), payroll_periods: null }], TODAY, null)).toEqual({ state: 'open' })
  })

  it('a period without a code is labelled by its date range', () => {
    const lock = todayLockFrom([row(later)], '2026-11-12', null)
    expect(lock).toMatchObject({ state: 'pending', periodLabel: 'Nov 11, 2026 to Nov 25, 2026' })
  })

  it('an open duty that started in a settled earlier window locks with reason open_start (pending and decided)', () => {
    expect(todayLockFrom([row(prev)], TODAY, '2026-10-20')).toEqual({ state: 'pending', reason: 'open_start', periodLabel: 'OCT-B', periodId: 'p-prev' })
    expect(todayLockFrom([row(prev, { review_status: 'approved' })], TODAY, '2026-10-20')).toMatchObject({ state: 'decided', reason: 'open_start' })
  })

  it('an open duty whose Start sits in an open window is not a lock', () => {
    expect(todayLockFrom([row(prev)], TODAY, '2026-10-30')).toEqual({ state: 'open' })
  })

  it('a settled today beats a settled open-start window', () => {
    const lock = todayLockFrom([row(prev, { review_status: 'approved' }), row(cur)], TODAY, '2026-10-20')
    expect(lock).toMatchObject({ state: 'pending', reason: 'today', periodLabel: 'NOV-A' })
  })

  it('the date handed in decides which window an open Start is in (a stray Start is the RPC\'s job)', () => {
    const rows = [row(prev)]
    expect(todayLockFrom(rows, TODAY, '2026-10-12')).toMatchObject({ reason: 'open_start' })
    expect(todayLockFrom(rows, TODAY, '2026-10-26')).toEqual({ state: 'open' })
  })
})

// A chainable, awaitable stand-in for a PostgREST builder: any method returns it, awaiting it gives `result`.
function sessionReturning(result: () => unknown) {
  const chain: Record<string, unknown> = {}
  const self = new Proxy(chain, {
    get: (_t, prop) => {
      if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => { try { return Promise.resolve(result()).then(res, rej) } catch (e) { return rej(e) } }
      return () => self
    },
  })
  return { from: vi.fn(() => self) } as never
}

describe('loadTodayLock', () => {
  beforeEach(() => {
    hasAdminClient.mockReset().mockReturnValue(true)
    rpc.mockReset().mockResolvedValue({ data: [], error: null })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('no settled rows and no open Start is open', async () => {
    const lock = await loadTodayLock(sessionReturning(() => ({ data: [], error: null })), 'sa-1', TODAY, NOW)
    expect(lock).toEqual({ state: 'open' })
    expect(rpc).toHaveBeenCalledWith('sa_engine_open_start_at', { p_sa_id: 'sa-1', p_at: new Date(NOW).toISOString() })
  })

  it('a failed session read is unknown, and the RPC is not asked', async () => {
    expect(await loadTodayLock(sessionReturning(() => ({ data: null, error: { message: 'x' }, status: 500 })), 'sa-1', TODAY, NOW)).toEqual({ state: 'unknown' })
    expect(await loadTodayLock(sessionReturning(() => ({ data: null, error: null, status: 0 })), 'sa-1', TODAY, NOW)).toEqual({ state: 'unknown' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a thrown session read is unknown', async () => {
    expect(await loadTodayLock(sessionReturning(() => { throw new Error('boom') }), 'sa-1', TODAY, NOW)).toEqual({ state: 'unknown' })
  })

  it('an RPC error is unknown', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'x' } })
    expect(await loadTodayLock(sessionReturning(() => ({ data: [], error: null })), 'sa-1', TODAY, NOW)).toEqual({ state: 'unknown' })
  })

  it('a thrown RPC is unknown', async () => {
    rpc.mockRejectedValue(new Error('boom'))
    expect(await loadTodayLock(sessionReturning(() => ({ data: [], error: null })), 'sa-1', TODAY, NOW)).toEqual({ state: 'unknown' })
  })

  it('no admin client is unknown', async () => {
    hasAdminClient.mockReturnValue(false)
    expect(await loadTodayLock(sessionReturning(() => ({ data: [], error: null })), 'sa-1', TODAY, NOW)).toEqual({ state: 'unknown' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('today already settled still shows, even when the RPC fails or there is no admin client', async () => {
    const session = sessionReturning(() => ({ data: [row(cur)], error: null }))
    rpc.mockResolvedValue({ data: null, error: { message: 'x' } })
    expect(await loadTodayLock(session, 'sa-1', TODAY, NOW)).toMatchObject({ state: 'pending', reason: 'today' })
    hasAdminClient.mockReturnValue(false)
    expect(await loadTodayLock(session, 'sa-1', TODAY, NOW)).toMatchObject({ state: 'pending', reason: 'today' })
  })

  it('an open Start in a settled earlier window locks with reason open_start (PHT date of open_at)', async () => {
    // 2026-10-24T17:00Z is 2026-10-25 01:00 PHT: the last day of OCT-B.
    rpc.mockResolvedValue({ data: [{ open_id: 'o1', open_at: '2026-10-24T17:00:00Z' }], error: null })
    const lock = await loadTodayLock(sessionReturning(() => ({ data: [row(prev, { review_status: 'approved' })], error: null })), 'sa-1', TODAY, NOW)
    expect(lock).toMatchObject({ state: 'decided', reason: 'open_start', periodLabel: 'OCT-B' })
  })

  it('the PHT date, not the UTC date, picks the window of the open Start', async () => {
    // 2026-10-25T17:00Z is 2026-10-26 01:00 PHT = first day of NOV-A (open), though its UTC date is the 25th (OCT-B, settled).
    rpc.mockResolvedValue({ data: [{ open_id: 'o1', open_at: '2026-10-25T17:00:00Z' }], error: null })
    const lock = await loadTodayLock(sessionReturning(() => ({ data: [row(prev)], error: null })), 'sa-1', TODAY, NOW)
    expect(lock).toEqual({ state: 'open' })
  })

  it('an open Start in an open window, or no Start row (none open or expired), is open', async () => {
    rpc.mockResolvedValue({ data: [{ open_id: 'o1', open_at: '2026-10-30T01:00:00Z' }], error: null })
    expect(await loadTodayLock(sessionReturning(() => ({ data: [row(prev)], error: null })), 'sa-1', TODAY, NOW)).toEqual({ state: 'open' })
    rpc.mockResolvedValue({ data: [], error: null })
    expect(await loadTodayLock(sessionReturning(() => ({ data: [row(prev)], error: null })), 'sa-1', TODAY, NOW)).toEqual({ state: 'open' })
    rpc.mockResolvedValue({ data: null, error: null })
    expect(await loadTodayLock(sessionReturning(() => ({ data: [row(prev)], error: null })), 'sa-1', TODAY, NOW)).toEqual({ state: 'open' })
  })

  it('logs constant messages only (no row data, no error text)', async () => {
    const spy = vi.spyOn(console, 'error')
    rpc.mockResolvedValue({ data: null, error: { message: 'secret-detail' } })
    await loadTodayLock(sessionReturning(() => ({ data: [], error: null })), 'sa-1', TODAY, NOW)
    await loadTodayLock(sessionReturning(() => ({ data: null, error: { message: 'secret-detail' }, status: 500 })), 'sa-1', TODAY, NOW)
    const logged = JSON.stringify(spy.mock.calls)
    expect(logged).not.toContain('secret-detail')
    expect(logged).not.toContain('sa-1')
  })
})
