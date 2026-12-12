/**
 * @vitest-environment jsdom
 */
// Each client getSession() caller must keep going when the auth lock hangs: no setAuth, still subscribes,
// and the hang is noted (source realtime / showcase) for the reload banner.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, renderHook } from '@testing-library/react'

const { getSession, setAuth, subscribed } = vi.hoisted(() => ({ getSession: vi.fn(), setAuth: vi.fn(), subscribed: vi.fn() }))

vi.mock('@/lib/supabase/client', () => {
  const makeChannel = () => {
    const ch: Record<string, unknown> = {}
    ch.on = () => ch
    ch.subscribe = () => { subscribed(); return ch }
    return ch
  }
  const client = {
    auth: { getSession },
    realtime: { setAuth },
    channel: () => makeChannel(),
    removeChannel: vi.fn(),
  }
  return { createClient: () => client }
})

import { DashboardRealtimeProvider } from '@/lib/hooks/useDashboardRealtime'
import { useSoundoffFeed } from '@/app/(showcase)/dashboard/admin/showcase/useSoundoffFeed'
import { useCriticalIncidentFeed } from '@/app/(showcase)/dashboard/admin/showcase/useCriticalIncidentFeed'
import { GET_SESSION_TIMEOUT_MS, _resetAuthLockHangForTests, getAuthLockHang, getAuthLockHangSource } from '@/lib/supabase/auth-lock-health'

beforeEach(() => {
  vi.useFakeTimers()
  getSession.mockReset()
  setAuth.mockReset()
  subscribed.mockReset()
  _resetAuthLockHangForTests()
  getSession.mockReturnValue(new Promise(() => {}))
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS) }) }

describe('getSession hang does not freeze the realtime subscribers', () => {
  it('useDashboardRealtime: waits at most the time box, skips setAuth, subscribes, notes a realtime hang', async () => {
    render(<DashboardRealtimeProvider userId="u1"><div /></DashboardRealtimeProvider>)
    await act(async () => { await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS - 1000) })
    expect(subscribed).not.toHaveBeenCalled()
    await settle()
    expect(setAuth).not.toHaveBeenCalled()
    expect(subscribed).toHaveBeenCalled()
    expect(getAuthLockHang()).toBe(true)
    expect(getAuthLockHangSource()).toBe('realtime')
  })

  it('R4-F1 useDashboardRealtime: the getSession settling late (a slow in-tab lock holder, not a stuck lock) withdraws the note', async () => {
    let resolve!: (v: unknown) => void
    getSession.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<DashboardRealtimeProvider userId="u1"><div /></DashboardRealtimeProvider>)
    await settle()
    expect(getAuthLockHang()).toBe(true)
    await act(async () => { resolve({ data: { session: null } }); await vi.advanceTimersByTimeAsync(0) })
    expect(getAuthLockHang()).toBe(false)
  })

  it('R4-F1 showcase feeds: same, withdrawn when the getSession settles late', async () => {
    let resolveA!: (v: unknown) => void
    let resolveB!: (v: unknown) => void
    getSession.mockReturnValueOnce(new Promise((r) => { resolveA = r })).mockReturnValueOnce(new Promise((r) => { resolveB = r }))
    renderHook(() => useSoundoffFeed(() => {}))
    renderHook(() => useCriticalIncidentFeed(() => {}))
    await settle()
    expect(getAuthLockHang()).toBe(true)
    await act(async () => { resolveA({ data: { session: null } }); await vi.advanceTimersByTimeAsync(0) })
    expect(getAuthLockHang()).toBe(true) // the other feed's call is still pending
    await act(async () => { resolveB({ data: { session: null } }); await vi.advanceTimersByTimeAsync(0) })
    expect(getAuthLockHang()).toBe(false)
  })

  it('useSoundoffFeed: same, noting a showcase hang', async () => {
    renderHook(() => useSoundoffFeed(() => {}))
    await settle()
    expect(setAuth).not.toHaveBeenCalled()
    expect(subscribed).toHaveBeenCalled()
    expect(getAuthLockHangSource()).toBe('showcase')
  })

  it('useCriticalIncidentFeed: same, noting a showcase hang', async () => {
    renderHook(() => useCriticalIncidentFeed(() => {}))
    await settle()
    expect(setAuth).not.toHaveBeenCalled()
    expect(subscribed).toHaveBeenCalled()
    expect(getAuthLockHangSource()).toBe('showcase')
  })

  it('a healthy getSession still applies the token before subscribing and notes nothing', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 'tok' } } })
    renderHook(() => useSoundoffFeed(() => {}))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(setAuth).toHaveBeenCalledWith('tok')
    expect(subscribed).toHaveBeenCalled()
    expect(getAuthLockHang()).toBe(false)
  })
})
