// lib/hooks/__tests__/useDashboardRealtime.test.tsx
// Regression test for the admin-dashboard realtime crash:
//   "cannot add `postgres_changes` callbacks for realtime:dashboard-admin:<uuid>
//    after `subscribe()`"
//
// This faithfully models the four @supabase/realtime-js facts that produce the
// bug (all verified against the installed v2.103.0):
//  1. RealtimeClient.channel(topic) DEDUPES by topic — it returns the existing
//     channel if one with that topic is already registered.
//  2. RealtimeChannel.on('postgres_changes', …) is ILLEGAL once the channel is
//     joined/joining — realtime-js throws "after `subscribe()`". The fake records
//     the illegal call so the test can assert the provider never makes it.
//  3. removeChannel() is async — the channel lingers in the registry (still
//     joined) until the server acks the unsubscribe.
//  4. createClient() is a module SINGLETON, so the channel registry survives
//     React remounts / client-side navigations within a tab.
//
// With a STATIC per-user topic, remounting the provider (StrictMode double-mount,
// or navigating away and back to an admin page) makes channel() dedupe to the
// lingering joined channel, and the .on() calls crash into the error boundary.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, act } from '@testing-library/react'
import { StrictMode } from 'react'

// --- Faithful fake of the realtime-js contract ----------------------------

const registry = new Map<string, ReturnType<typeof makeChannel>>()
const onAfterSubscribeIncidents: string[] = []
const requestedTopics: string[] = []
const eventLog: string[] = [] // ordered: 'setAuth' / 'subscribe'

let nextStatus = 'SUBSCRIBED'

function makeChannel(topic: string) {
  let joined = false
  const ch = {
    topic,
    on(type: string, _filter?: unknown, _cb?: unknown) {
      // realtime-js throws here when the channel is already joined/joining.
      if (joined && type === 'postgres_changes') onAfterSubscribeIncidents.push(topic)
      return ch
    },
    subscribe(cb?: (s: string) => void) {
      joined = true
      eventLog.push('subscribe')
      if (cb) queueMicrotask(() => cb(nextStatus))
      return ch
    },
  }
  return ch
}

const fakeClient = {
  auth: {
    getSession: async () => ({ data: { session: { access_token: 'tok-abc' } } }),
  },
  realtime: {
    setAuth: async (_t: string) => {
      eventLog.push('setAuth')
    },
  },
  channel(topic: string) {
    requestedTopics.push(topic)
    const existing = registry.get(topic)
    if (existing) return existing // dedupe by topic (fact #1)
    const ch = makeChannel(topic)
    registry.set(topic, ch)
    return ch
  },
  // async + does NOT synchronously remove → the channel lingers (fact #3).
  removeChannel: async (_ch: unknown) => {},
}

// createClient() is a singleton in production — return the SAME fake every call
// so the registry persists across mounts (fact #4).
vi.mock('@/lib/supabase/client', () => ({ createClient: () => fakeClient }))

import { DashboardRealtimeProvider } from '@/lib/hooks/useDashboardRealtime'

const flush = async () => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  registry.clear()
  onAfterSubscribeIncidents.length = 0
  requestedTopics.length = 0
  eventLog.length = 0
  nextStatus = 'SUBSCRIBED'
  vi.useRealTimers()
})

describe('DashboardRealtimeProvider realtime channel', () => {
  it('never registers postgres_changes on an already-subscribed channel when the provider remounts', async () => {
    // Mount 1 — subscribes a channel that lingers in the singleton registry.
    const first = render(
      <DashboardRealtimeProvider userId="u1">
        <span>child</span>
      </DashboardRealtimeProvider>,
    )
    await flush()

    // Navigate away: cleanup fires removeChannel (async no-op → channel lingers joined).
    first.unmount()
    await flush()

    // Navigate back: a fresh provider instance mounts (same userId).
    render(
      <DashboardRealtimeProvider userId="u1">
        <span>child</span>
      </DashboardRealtimeProvider>,
    )
    await flush()

    // With a static topic, channel('dashboard-admin:u1') dedupes to the lingering
    // joined channel and the .on() calls are illegal. A fresh topic per subscribe
    // avoids it entirely.
    expect(onAfterSubscribeIncidents).toEqual([])
  })

  it('survives a React StrictMode double-mount without an after-subscribe error', async () => {
    await act(async () => {
      render(
        <StrictMode>
          <DashboardRealtimeProvider userId="u2">
            <span>child</span>
          </DashboardRealtimeProvider>
        </StrictMode>,
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    await flush()
    expect(onAfterSubscribeIncidents).toEqual([])
  })

  it('authenticates the realtime socket (setAuth) before subscribing', async () => {
    render(
      <DashboardRealtimeProvider userId="u3">
        <span>child</span>
      </DashboardRealtimeProvider>,
    )
    await flush()

    // RLS-gated tables (admin_notifications, sa_critical_incidents, guard_requests,
    // guard_movement_reports) drop postgres_changes for an anon socket. setAuth must
    // run before subscribe so the socket authenticates as the signed-in user.
    expect(eventLog).toContain('setAuth')
    expect(eventLog.indexOf('setAuth')).toBeLessThan(eventLog.indexOf('subscribe'))
  })
})

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}
const subscribes = () => eventLog.filter((e) => e === 'subscribe').length

describe('DashboardRealtimeProvider — tab visibility (characterisation: unchanged by the shared hook)', () => {
  afterEach(() => { delete (document as unknown as Record<string, unknown>).visibilityState; vi.useRealTimers() })

  it('a live channel is NOT rebuilt when the tab comes back', async () => {
    render(<DashboardRealtimeProvider userId="v1"><span>c</span></DashboardRealtimeProvider>)
    await flush()
    expect(subscribes()).toBe(1)
    await act(async () => { setVisibility('hidden'); setVisibility('visible') })
    await flush()
    expect(subscribes()).toBe(1)
  })

  it('a dropped channel is rebuilt at once when the tab becomes visible, before the backoff timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    nextStatus = 'CHANNEL_ERROR'
    render(<DashboardRealtimeProvider userId="v2"><span>c</span></DashboardRealtimeProvider>)
    await flush()
    expect(subscribes()).toBe(1) // dropped; a 1 s retry is pending
    nextStatus = 'SUBSCRIBED'
    await act(async () => { setVisibility('visible') })
    await flush()
    expect(subscribes()).toBe(2) // rebuilt now, not after the timer
  })

  it('hidden parks the pending backoff retry (it does not fire while the tab sleeps)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    nextStatus = 'CHANNEL_ERROR'
    render(<DashboardRealtimeProvider userId="v3"><span>c</span></DashboardRealtimeProvider>)
    await flush()
    await act(async () => { setVisibility('hidden') })
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(subscribes()).toBe(1) // the retry was cleared
  })
})
