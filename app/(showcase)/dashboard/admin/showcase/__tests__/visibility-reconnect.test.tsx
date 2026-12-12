import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

const h = vi.hoisted(() => ({ cbs: [] as Array<(s: string) => void>, created: 0, removed: 0 }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    // A signed-in client: a channel joined without a user token is NOT connected (#1994, see unauth-join.test.tsx).
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok-1' } } }) },
    realtime: { setAuth: async () => {} },
    channel: () => {
      h.created += 1
      const ch: Record<string, unknown> = {}
      ch.on = () => ch
      ch.subscribe = (cb: (s: string) => void) => { h.cbs.push(cb); return ch }
      return ch
    },
    removeChannel: () => { h.removed += 1 },
  }),
}))

import { useSoundoffFeed } from '../useSoundoffFeed'
import { useCriticalIncidentFeed } from '../useCriticalIncidentFeed'

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })

beforeEach(() => {
  h.cbs.length = 0; h.created = 0; h.removed = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  delete (document as unknown as Record<string, unknown>).visibilityState
  vi.useRealTimers()
})

describe.each([
  ['useSoundoffFeed', () => useSoundoffFeed(() => {})],
  ['useCriticalIncidentFeed', () => useCriticalIncidentFeed(() => {})],
])('%s — tab visibility', (_name, useFeed) => {
  it('a connected channel is not churned when the tab comes back', async () => {
    renderHook(useFeed); await settle()
    await act(async () => { h.cbs[0]('SUBSCRIBED') })
    await act(async () => { setVisibility('hidden'); setVisibility('visible') }); await settle()
    expect(h.created).toBe(1); expect(h.removed).toBe(0)
  })

  it('a dropped channel is rebuilt immediately on visible (old channel removed, no wait for the backoff)', async () => {
    renderHook(useFeed); await settle()
    await act(async () => { h.cbs[0]('CHANNEL_ERROR') }) // removes it and schedules a retry
    expect(h.removed).toBe(1)
    await act(async () => { setVisibility('visible') }); await settle()
    expect(h.created).toBe(2)
  })

  it('hidden parks a pending retry; nothing resubscribes while the tab sleeps', async () => {
    renderHook(useFeed); await settle()
    await act(async () => { h.cbs[0]('CHANNEL_ERROR') })
    await act(async () => { setVisibility('hidden') })
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) }); await settle()
    expect(h.created).toBe(1)
  })

  it('unmount removes the listener (a later visible event rebuilds nothing)', async () => {
    const { unmount } = renderHook(useFeed); await settle()
    await act(async () => { h.cbs[0]('CHANNEL_ERROR') })
    unmount()
    const before = h.created
    await act(async () => { setVisibility('visible') }); await settle()
    expect(h.created).toBe(before)
  })
})
