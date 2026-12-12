/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import type { LocalSession } from '@/lib/offline/local-session'

const m = vi.hoisted(() => ({
  session: { kind: 'user', id: 'A' } as LocalSession,
  owner: null as string | null,
  events: [] as string[],
  clear: vi.fn(),
  write: vi.fn(),
}))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => m.session }))
vi.mock('@/lib/offline/clear-user-data', () => ({ clearOfflineUserData: m.clear }))
vi.mock('@/lib/offline/data-owner', () => ({
  readDataOwner: async () => m.owner,
  writeDataOwner: m.write,
  markDataOwnerSettled: () => {},
}))

import OfflineDataOwner from '../OfflineDataOwner'
import { useSessionOwner } from '@/lib/offline/use-session-owner'
import { resetSignedOutLatchForTests } from '@/lib/offline/notices'

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

beforeEach(() => {
  m.session = { kind: 'user', id: 'A' }
  m.owner = null
  m.events = []
  m.clear.mockReset()
  m.clear.mockImplementation(async () => { m.events.push('clear') })
  m.write.mockReset()
  m.write.mockImplementation(async (id: string) => { m.events.push(`stamp:${id}`); m.owner = id; return true })
})
afterEach(() => { cleanup(); resetSignedOutLatchForTests(); vi.useRealTimers() })

describe('OfflineDataOwner', () => {
  it('an unstamped phone with user A signed in: clears, then stamps A (clear BEFORE stamp)', async () => {
    render(<OfflineDataOwner />)
    await settle()
    expect(m.events).toEqual(['clear', 'stamp:A'])
  })

  it('same owner: does nothing', async () => {
    m.owner = 'A'
    render(<OfflineDataOwner />)
    await settle()
    expect(m.clear).not.toHaveBeenCalled()
    expect(m.write).not.toHaveBeenCalled()
  })

  it.each([{ kind: 'unknown' }, { kind: 'signed-out' }] as LocalSession[])('%o: does nothing', async (session) => {
    m.session = session
    m.owner = 'B'
    render(<OfflineDataOwner />)
    await settle()
    expect(m.clear).not.toHaveBeenCalled()
    expect(m.write).not.toHaveBeenCalled()
  })

  it('AT12: the cookie is replaced by B (auth callback path): clears and re-stamps', async () => {
    m.owner = 'A'
    render(<OfflineDataOwner />)
    await settle()
    expect(m.clear).not.toHaveBeenCalled()
    m.session = { kind: 'user', id: 'B' }
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await settle()
    expect(m.events).toEqual(['clear', 'stamp:B'])
  })

  it('F7: the profile id changes without remounting the layout -> clear + re-stamp runs (new key)', async () => {
    m.owner = 'A'
    const { rerender } = render(<OfflineDataOwner key="A" />)
    await settle()
    expect(m.events).toEqual([])
    m.session = { kind: 'user', id: 'B' }
    rerender(<OfflineDataOwner key="B" />)
    await settle()
    expect(m.events).toEqual(['clear', 'stamp:B'])
  })

  it('also re-evaluates on visibilitychange, pageshow and the 30 s timer', async () => {
    vi.useFakeTimers()
    m.owner = 'A'
    render(<OfflineDataOwner />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    for (const fire of [
      () => document.dispatchEvent(new Event('visibilitychange')),
      () => window.dispatchEvent(new Event('pageshow')),
      () => vi.advanceTimersByTime(30_000),
    ]) {
      m.session = { kind: 'user', id: m.owner === 'A' ? 'B' : 'A' }
      m.events = []
      await act(async () => { fire(); await vi.advanceTimersByTimeAsync(0) })
      expect(m.events.length).toBe(2)
    }
  })

  it('clear fails: stamping is still attempted, and A\'s data is still closed by the gate rule', async () => {
    m.owner = 'A'
    m.session = { kind: 'user', id: 'B' }
    m.clear.mockRejectedValue(new Error('storage gone'))
    render(<OfflineDataOwner />)
    await settle()
    expect(m.write).toHaveBeenCalledWith('B')
    const { result } = renderHook(() => useSessionOwner('A'))
    await settle()
    expect(result.current).toBe(false)
  })

  it('the cookie changes to B while the clear for A runs: A is not stamped over B\'s cookie', async () => {
    m.clear.mockImplementation(async () => { m.session = { kind: 'user', id: 'B' } })
    render(<OfflineDataOwner />)
    await settle()
    expect(m.write).not.toHaveBeenCalledWith('A')
  })

  it('a stamp that cannot be written is not retried in a loop for the same user', async () => {
    m.write.mockResolvedValue(false)
    render(<OfflineDataOwner />)
    await settle()
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await settle()
    expect(m.clear).toHaveBeenCalledTimes(1)
  })

  it('admin-only session (no PickerCacheSeeder mounted) still tidies (F3)', async () => {
    render(<OfflineDataOwner />)
    await settle()
    expect(m.clear).toHaveBeenCalledTimes(1)
  })

  it('does not stamp or clear for a user who is signing out (latched)', async () => {
    const { markSignedOutLatch } = await import('@/lib/offline/notices')
    markSignedOutLatch('A', null, 'a1')
    render(<OfflineDataOwner />)
    await settle()
    expect(m.clear).not.toHaveBeenCalled()
    expect(m.write).not.toHaveBeenCalled()
  })
})
