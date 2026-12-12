// #1994 for the two showcase feeds: a channel that joined WITHOUT the user's token (getSession timed out) authenticates as
// anon and has RLS drop every event while still reporting SUBSCRIBED. These feeds have no read to poll; their stand-in is
// `connected`, which keeps the rebuild-on-visible armed until the late token has been applied with setAuth AND a channel that
// joined with it reports SUBSCRIBED (a token cannot reach a channel whose anon join is already sent, so a late token rebuilds).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { GET_SESSION_TIMEOUT_MS, _resetAuthLockHangForTests } from '@/lib/supabase/auth-lock-health'

type AuthListener = (event: string, session: { access_token?: string } | null) => void
const h = vi.hoisted(() => ({
  cbs: [] as Array<(s: string) => void>,
  created: 0,
  removed: 0,
  chans: [] as Array<Record<string, unknown>>,
  removedChans: [] as Array<Record<string, unknown>>,
  order: [] as string[],
  unsubscribed: 0,
  authListeners: [] as AuthListener[],
  setAuth: null as unknown as ReturnType<typeof vi.fn>,
  getSession: null as unknown as ReturnType<typeof vi.fn>,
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
      ch.subscribe = (cb: (s: string) => void) => { h.cbs.push(cb); return ch }
      return ch
    },
    removeChannel: (c: Record<string, unknown>) => { h.removed += 1; h.removedChans.push(c) },
  }),
}))

import { useSoundoffFeed } from '../useSoundoffFeed'
import { useCriticalIncidentFeed } from '../useCriticalIncidentFeed'

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const emitAuth = async (event: string, token: string | null) => {
  await act(async () => { for (const l of [...h.authListeners]) l(event, token ? { access_token: token } : null) })
  await flush()
}

beforeEach(() => {
  h.chans.length = 0; h.removedChans.length = 0; h.order.length = 0
  h.cbs.length = 0; h.created = 0; h.removed = 0; h.unsubscribed = 0; h.authListeners = []
  h.setAuth.mockClear(); h.getSession.mockClear()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  delete (document as unknown as Record<string, unknown>).visibilityState
  _resetAuthLockHangForTests()
  vi.useRealTimers()
})

describe.each([
  ['useSoundoffFeed', () => useSoundoffFeed(() => {})],
  ['useCriticalIncidentFeed', () => useCriticalIncidentFeed(() => {})],
])('%s: a channel that joined without a user token (#1994)', (_name, useFeed) => {
  async function mountUnauthenticated() {
    h.getSession.mockImplementationOnce(() => new Promise(() => {})) // a stuck auth lock
    const view = renderHook(useFeed)
    await flush()
    await advance(GET_SESSION_TIMEOUT_MS)
    return view
  }

  it('SUBSCRIBED does not count as connected: becoming visible rebuilds the channel', async () => {
    await mountUnauthenticated()
    expect(h.created).toBe(1)
    await act(async () => { h.cbs[0]('SUBSCRIBED') })
    await act(async () => { setVisibility('visible') }); await flush()
    expect(h.created).toBe(2)
    expect(h.removed).toBe(1)
  })

  it('a late token rebuilds the channel; the REBUILT channel counts as connected once it reports SUBSCRIBED', async () => {
    await mountUnauthenticated()
    await act(async () => { h.cbs[0]('SUBSCRIBED') })
    await emitAuth('TOKEN_REFRESHED', 'tok-late')
    expect(h.setAuth).toHaveBeenCalledWith('tok-late')
    expect(h.unsubscribed).toBe(1)
    expect(h.created).toBe(2) // rebuilt: the anon join cannot be upgraded
    expect(h.removedChans).toEqual([h.chans[0]])
    await act(async () => { h.cbs[1]('SUBSCRIBED') })
    await act(async () => { setVisibility('visible') }); await flush()
    expect(h.created).toBe(2) // connected now: no churn
  })

  it('a token that lands while the first channel is still joining: the old join is not trusted, only the new one is', async () => {
    await mountUnauthenticated()
    await emitAuth('SIGNED_IN', 'tok-late')
    expect(h.removedChans).toEqual([h.chans[0]])
    expect(h.created).toBe(2)
    expect(h.order.slice(-2)).toEqual(['setAuth', 'channel']) // the new channel is created AFTER the token is on the socket
    await act(async () => { h.cbs[0]('SUBSCRIBED') }) // the anon join acks late: ignored
    await act(async () => { setVisibility('visible') }); await flush()
    expect(h.created).toBe(3) // still not connected, so becoming visible rebuilds again
  })

  it('overlapping subscribe attempts: one channel survives, the superseded attempt stops its auth listener, unmount stops the rest', async () => {
    h.getSession.mockImplementationOnce(() => new Promise(() => {})) // attempt A: stuck
    const { unmount } = renderHook(useFeed)
    await flush()
    await act(async () => { setVisibility('hidden') })
    await act(async () => { setVisibility('visible') }) // attempt B starts while A is still awaiting
    await flush()
    expect(h.created).toBe(1) // B built its channel
    await advance(GET_SESSION_TIMEOUT_MS) // A's time box ends: A is superseded and must not build a second channel
    expect(h.created).toBe(1)
    expect(h.unsubscribed).toBe(1) // A's auth watcher is stopped (B was authenticated and registered none)
    expect(h.authListeners).toHaveLength(0)
    unmount()
    expect(h.removedChans).toEqual([h.chans[0]])
  })

  it('a late token while a retry is pending rebuilds once (the backoff timer does not add a second channel)', async () => {
    await mountUnauthenticated()
    await act(async () => { h.cbs[0]('CHANNEL_ERROR') }) // schedules a backoff re-subscribe
    expect(h.created).toBe(1)
    await emitAuth('SIGNED_IN', 'tok-late')
    expect(h.created).toBe(2)
    await advance(60_000)
    expect(h.created).toBe(2)
  })

  it('a rebuild drops the previous attempt\'s auth listener', async () => {
    await mountUnauthenticated()
    await act(async () => { h.cbs[0]('SUBSCRIBED') })
    expect(h.authListeners).toHaveLength(1)
    await act(async () => { setVisibility('visible') }) // rebuild: getSession answers this time
    await flush()
    expect(h.authListeners).toHaveLength(0)
    expect(h.setAuth).toHaveBeenCalledWith('tok-1')
  })

  it('normal path unchanged: a token at subscribe means SUBSCRIBED is connected and no auth listener exists', async () => {
    renderHook(useFeed); await flush()
    expect(h.setAuth).toHaveBeenCalledWith('tok-1')
    await act(async () => { h.cbs[0]('SUBSCRIBED') })
    await act(async () => { setVisibility('visible') }); await flush()
    expect(h.created).toBe(1)
    expect(h.authListeners).toHaveLength(0)
  })

  it('unmounting while unauthenticated removes the auth listener (a later token applies nothing)', async () => {
    const { unmount } = await mountUnauthenticated()
    await act(async () => { h.cbs[0]('SUBSCRIBED') })
    expect(h.authListeners).toHaveLength(1)
    unmount()
    expect(h.authListeners).toHaveLength(0)
    await emitAuth('TOKEN_REFRESHED', 'tok-late')
    expect(h.setAuth).not.toHaveBeenCalled()
  })
})
