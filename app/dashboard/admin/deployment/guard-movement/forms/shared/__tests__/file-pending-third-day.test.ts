// filePendingThirdDayUpdates sends one fileThirdDayUpdate per staged update, in sequence, AFTER the leave is saved. If another
// account signs in during that window (quick-file submitLocked) the rest must not go out on the new account's cookie.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fileThirdDayUpdate = vi.hoisted(() => vi.fn())
vi.mock('../../rbtd/decision-support-actions', () => ({ fileThirdDayUpdate }))
const localSessionUser = vi.hoisted(() => vi.fn())
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser }))

import { accountChangedSince, filePendingThirdDayUpdates, pinFilerAccount } from '../file-pending-third-day'

const upd = (d: string) => ({ reportDate: d, conditionUpdate: 'ok', contactedBy: 'x', attachmentUrl: null })
const PENDING = [upd('2026-10-01'), upd('2026-10-02'), upd('2026-10-03')]
const base = { pending: PENDING, guardId: 'g1', parentMovementId: 'm1', leaveType: 'sick' as const }

beforeEach(() => {
  vi.clearAllMocks()
  fileThirdDayUpdate.mockResolvedValue({ ok: true })
})

describe('filePendingThirdDayUpdates lock recheck', () => {
  it('locked before the first send: nothing is sent, everything is skipped', async () => {
    const res = await filePendingThirdDayUpdates({ ...base, isLocked: () => true })
    expect(fileThirdDayUpdate).not.toHaveBeenCalled()
    expect(res).toEqual({ filed: 0, failed: 0, skipped: 3 })
  })

  it('the lock flips after the first send: one is sent, the rest are skipped and never sent', async () => {
    let locked = false
    fileThirdDayUpdate.mockImplementation(async () => { locked = true; return { ok: true } })
    const res = await filePendingThirdDayUpdates({ ...base, isLocked: () => locked })
    expect(fileThirdDayUpdate).toHaveBeenCalledTimes(1)
    expect(fileThirdDayUpdate.mock.calls[0][0].reportDate).toBe('2026-10-01')
    expect(res).toEqual({ filed: 1, failed: 0, skipped: 2 })
  })

  it('a failed send then a lock: failed and skipped are both counted', async () => {
    let locked = false
    fileThirdDayUpdate.mockImplementation(async () => { locked = true; return { ok: false, error: 'x' } })
    const res = await filePendingThirdDayUpdates({ ...base, isLocked: () => locked })
    expect(res).toEqual({ filed: 0, failed: 1, skipped: 2 })
  })

  it('never locked: every update is sent, as before', async () => {
    const res = await filePendingThirdDayUpdates({ ...base, isLocked: () => false })
    expect(fileThirdDayUpdate).toHaveBeenCalledTimes(3)
    expect(res).toEqual({ filed: 3, failed: 0, skipped: 0 })
  })

  it('no isLocked option: behaves as never locked', async () => {
    const res = await filePendingThirdDayUpdates(base)
    expect(res).toEqual({ filed: 3, failed: 0, skipped: 0 })
  })
})

describe('accountChangedSince / pinFilerAccount', () => {
  it('same user: not locked', () => {
    localSessionUser.mockReturnValue({ kind: 'user', id: 'u1' })
    expect(accountChangedSince('u1')).toBe(false)
  })
  it('a different user: locked', () => {
    localSessionUser.mockReturnValue({ kind: 'user', id: 'u2' })
    expect(accountChangedSince('u1')).toBe(true)
  })
  it('signed-out or unreadable cookie: not "another account", so not locked', () => {
    localSessionUser.mockReturnValue({ kind: 'signed-out' })
    expect(accountChangedSince('u1')).toBe(false)
    localSessionUser.mockReturnValue({ kind: 'unknown' })
    expect(accountChangedSince('u1')).toBe(false)
  })
  it('no pinned filer (nothing to compare): never locked', () => {
    localSessionUser.mockReturnValue({ kind: 'user', id: 'u2' })
    expect(accountChangedSince(null)).toBe(false)
  })
  it('pins the given userId, else the cookie user, else null', () => {
    localSessionUser.mockReturnValue({ kind: 'user', id: 'cookie' })
    expect(pinFilerAccount('latched')).toBe('latched')
    expect(pinFilerAccount('')).toBe('cookie')
    expect(pinFilerAccount(undefined)).toBe('cookie')
    localSessionUser.mockReturnValue({ kind: 'signed-out' })
    expect(pinFilerAccount(undefined)).toBeNull()
    localSessionUser.mockReturnValue({ kind: 'unknown' })
    expect(pinFilerAccount(undefined)).toBeNull()
  })
})
