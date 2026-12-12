// lib/hooks/__tests__/useDashboardRealtime.unauth.test.tsx
//
// #1994: a channel that joined WITHOUT the user's token (getSession timed out) authenticates as anon, reports SUBSCRIBED
// and then has RLS drop every event. The store must not say 'open' for it: it stays 'reconnecting' (the offline pill and the
// rebuild-on-visible hang off that) until the token has been applied with setAuth AND a channel that joined WITH it reports
// SUBSCRIBED: the token cannot reach a channel whose anon join is already sent (realtime-js only pushes access_token to a
// channel that is already joined), so a late token rebuilds the channel and only the rebuilt channel's SUBSCRIBED is trusted.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, act, cleanup } from '@testing-library/react'
import { GET_SESSION_TIMEOUT_MS, _resetAuthLockHangForTests } from '@/lib/supabase/auth-lock-health'

type AuthListener = (event: string, session: { access_token?: string } | null) => void
const h = vi.hoisted(() => ({
  statusCbs: [] as Array<(s: string) => void>,
  authListeners: [] as AuthListener[],
  unsubscribed: 0,
  setAuth: null as unknown as ReturnType<typeof vi.fn>,
  getSession: null as unknown as ReturnType<typeof vi.fn>,
  created: 0,
  chans: [] as Array<Record<string, unknown>>,
  removedChans: [] as Array<Record<string, unknown>>,
  order: [] as string[],
}))
h.setAuth = vi.fn(async (_t: string) => { h.order.push('setAuth') })
h.getSession = vi.fn(async () => ({ data: { session: { access_token: 'tok-1' } } }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getSession: h.getSession,
      onAuthStateChange: (cb: AuthListener) => {
        h.authListeners.push(cb)
        return { data: { subscription: { unsubscribe: () => { h.unsubscribed += 1; h.authListeners = h.authListeners.filter((l) => l !== cb) } } } }
      },
    },
    realtime: { setAuth: h.setAuth },
    channel: () => {
      h.created += 1
      h.order.push('channel')
      const ch: Record<string, unknown> = {}
      h.chans.push(ch)
      ch.on = () => ch
      ch.subscribe = (cb: (s: string) => void) => { h.statusCbs.push(cb); return ch }
      return ch
    },
    removeChannel: (c: Record<string, unknown>) => { h.removedChans.push(c) },
  }),
}))

import { DashboardRealtimeProvider, useDashboardRealtime } from '@/lib/hooks/useDashboardRealtime'

function Status() {
  const { connectionStatus } = useDashboardRealtime()
  return <span data-testid="status">{connectionStatus}</span>
}
const mount = () => render(<DashboardRealtimeProvider userId="u1"><Status /></DashboardRealtimeProvider>)
const statusText = () => document.querySelector('[data-testid="status"]')?.textContent
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const lastStatusCb = () => h.statusCbs[h.statusCbs.length - 1]
const emitAuth = async (event: string, token: string | null) => {
  await act(async () => { for (const l of [...h.authListeners]) l(event, token ? { access_token: token } : null) })
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  h.statusCbs.length = 0
  h.authListeners = []
  h.unsubscribed = 0
  h.created = 0
  h.chans.length = 0
  h.removedChans.length = 0
  h.order.length = 0
  h.setAuth.mockClear()
  h.getSession.mockClear()
})
afterEach(() => {
  cleanup()
  _resetAuthLockHangForTests()
  vi.useRealTimers()
})

async function mountUnauthenticated() {
  h.getSession.mockImplementationOnce(() => new Promise(() => {})) // a stuck auth lock
  const view = mount()
  await flush()
  await advance(GET_SESSION_TIMEOUT_MS)
  return view
}

describe('DashboardRealtimeProvider: a channel that joined without a user token (#1994)', () => {
  it('SUBSCRIBED does not report open while unauthenticated', async () => {
    await mountUnauthenticated()
    expect(h.setAuth).not.toHaveBeenCalled()
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    expect(statusText()).toBe('reconnecting')
  })

  it('reports open only when the REBUILT channel (joined with the late token) reports SUBSCRIBED', async () => {
    await mountUnauthenticated()
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    await emitAuth('TOKEN_REFRESHED', 'tok-late')
    expect(h.setAuth).toHaveBeenCalledWith('tok-late')
    expect(statusText()).toBe('reconnecting') // the anon channel's join cannot be upgraded: not live until the new join
    expect(h.unsubscribed).toBe(1) // the auth listener is gone
    expect(h.created).toBe(2)
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    expect(statusText()).toBe('open')
  })

  it('stays reconnecting when setAuth fails, and retries on the next auth event', async () => {
    await mountUnauthenticated()
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    h.setAuth.mockRejectedValueOnce(new Error('socket closed'))
    await emitAuth('TOKEN_REFRESHED', 'tok-a')
    expect(statusText()).toBe('reconnecting')
    await emitAuth('TOKEN_REFRESHED', 'tok-b')
    expect(statusText()).toBe('reconnecting')
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    expect(statusText()).toBe('open')
  })

  it('a token that lands while the first channel is still joining rebuilds it: the old join is not trusted, the new one is', async () => {
    await mountUnauthenticated()
    const first = h.chans[0]
    const firstCb = lastStatusCb()
    await emitAuth('SIGNED_IN', 'tok-late')
    expect(h.removedChans).toEqual([first]) // the anon join is torn down
    expect(h.created).toBe(2) // and a new channel is created ...
    expect(h.order.slice(-2)).toEqual(['setAuth', 'channel']) // ... AFTER the token is on the socket, so ITS join carries it
    expect(statusText()).not.toBe('open')
    await act(async () => { firstCb('SUBSCRIBED') }) // the anon join acks late: it must not count
    expect(statusText()).not.toBe('open')
    await act(async () => { lastStatusCb()('SUBSCRIBED') }) // the rebuilt channel
    expect(statusText()).toBe('open')
  })

  it('a token that lands while a reconnect is pending rebuilds once: the pending timer does not make a second channel', async () => {
    await mountUnauthenticated()
    await act(async () => { lastStatusCb()('CHANNEL_ERROR') })
    expect(h.created).toBe(1)
    await emitAuth('SIGNED_IN', 'tok-late')
    expect(h.created).toBe(2)
    await advance(60_000) // the backoff timer would have fired
    expect(h.created).toBe(2)
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    expect(statusText()).toBe('open')
  })

  it('overlapping subscribe attempts: only the newest survives and the superseded attempt stops its auth listener', async () => {
    h.getSession.mockImplementationOnce(() => new Promise(() => {})) // attempt A: stuck
    const { unmount } = mount()
    await flush()
    // The tab goes hidden then visible inside A's time box: attempt B starts while A is still awaiting.
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush() // B authenticates (getSession answers) and builds its channel
    expect(h.created).toBe(1)
    await advance(GET_SESSION_TIMEOUT_MS) // A's time box ends: A must be dropped, not build a second channel
    expect(h.created).toBe(1)
    expect(h.authListeners).toHaveLength(0) // A's watcher was stopped (B is authenticated and registers none)
    expect(h.unsubscribed).toBe(1)
    unmount()
    expect(h.removedChans).toEqual([h.chans[0]])
    delete (document as unknown as Record<string, unknown>).visibilityState
  })

  it('normal path unchanged: a token at subscribe reports open at SUBSCRIBED and registers no auth listener', async () => {
    mount()
    await flush()
    expect(h.setAuth).toHaveBeenCalledWith('tok-1')
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    expect(statusText()).toBe('open')
    expect(h.authListeners).toHaveLength(0)
  })

  it('unmounting while unauthenticated removes the auth listener (a later token applies nothing)', async () => {
    const { unmount } = await mountUnauthenticated()
    await act(async () => { lastStatusCb()('SUBSCRIBED') })
    expect(h.authListeners).toHaveLength(1)
    unmount()
    expect(h.authListeners).toHaveLength(0)
    expect(h.unsubscribed).toBe(1)
    await emitAuth('TOKEN_REFRESHED', 'tok-late')
    expect(h.setAuth).not.toHaveBeenCalled()
  })
})
