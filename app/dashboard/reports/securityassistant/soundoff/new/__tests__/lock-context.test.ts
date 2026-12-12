import { describe, it, expect, vi, beforeEach } from 'vitest'

const findEmployeeIdForUserOrThrow = vi.fn()
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserOrThrow: (...a: unknown[]) => findEmployeeIdForUserOrThrow(...a) }))
const loadTodayLock = vi.fn()
vi.mock('@/lib/sa-payroll/today-lock', () => ({ loadTodayLock: (...a: unknown[]) => loadTodayLock(...a) }))

import { resolveSaForLock, lockForSa } from '../lock-context'

const sb = {} as never

beforeEach(() => {
  findEmployeeIdForUserOrThrow.mockReset()
  loadTodayLock.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('resolveSaForLock', () => {
  it('a found SA record gives its id', async () => {
    findEmployeeIdForUserOrThrow.mockResolvedValue('sa-1')
    expect(await resolveSaForLock(sb, 'u1', 'sa-soundoff')).toEqual({ saId: 'sa-1', lookupFailed: false })
  })
  it('a genuine null (no SA record, e.g. an admin) is not a failure', async () => {
    findEmployeeIdForUserOrThrow.mockResolvedValue(null)
    expect(await resolveSaForLock(sb, 'u1', 'sa-soundoff')).toEqual({ saId: null, lookupFailed: false })
  })
  it('a thrown lookup gives a null id and lookupFailed', async () => {
    findEmployeeIdForUserOrThrow.mockRejectedValue(new Error('employee lookup failed'))
    expect(await resolveSaForLock(sb, 'u1', 'sa-soundoff')).toEqual({ saId: null, lookupFailed: true })
  })
  it.each([
    ['sa-soundoff', '[sa-soundoff] new page: employee lookup failed'],
    ['sa-inspection', '[sa-inspection] new page: employee lookup failed'],
  ] as const)('a failed lookup on %s logs only that surface constant line', async (surface, line) => {
    findEmployeeIdForUserOrThrow.mockRejectedValue(new Error('secret row text'))
    const spy = vi.spyOn(console, 'error')
    spy.mockClear()
    await resolveSaForLock(sb, 'u1', surface)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(line)
  })
})

describe('lockForSa', () => {
  it('a failed lookup is unknown and reads nothing', async () => {
    expect(await lockForSa(sb, { saId: null, lookupFailed: true }, '2026-11-05', 1)).toEqual({ state: 'unknown' })
    expect(loadTodayLock).not.toHaveBeenCalled()
  })
  it('no SA record means no banner and no reads', async () => {
    expect(await lockForSa(sb, { saId: null, lookupFailed: false }, '2026-11-05', 1)).toBeNull()
    expect(loadTodayLock).not.toHaveBeenCalled()
  })
  it('an SA id loads the lock for the request today / now', async () => {
    loadTodayLock.mockResolvedValue({ state: 'open' })
    expect(await lockForSa(sb, { saId: 'sa-1', lookupFailed: false }, '2026-11-05', 99)).toEqual({ state: 'open' })
    expect(loadTodayLock).toHaveBeenCalledWith(sb, 'sa-1', '2026-11-05', 99)
  })
})
