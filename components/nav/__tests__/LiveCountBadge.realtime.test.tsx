// components/nav/__tests__/LiveCountBadge.realtime.test.tsx
//
// The realtime branch of <LiveCountBadge>: which feed each key listens to, auth before subscribe, reconciling
// on every SUBSCRIBED, the fetch-based single-flight read, failure -> stale -> retry, and the channel-error poll
// fallback. The Supabase client is a hand-rolled fake that records the call order and lets a test drive the
// channel status and the postgres_changes callback.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { LiveCountBadge } from '../LiveCountBadge'
import { POLL_BASE_MS } from '@/lib/ui/poll-health'
import { GET_SESSION_TIMEOUT_MS, _resetAuthLockHangForTests, getAuthLockHangSource } from '@/lib/supabase/auth-lock-health'

type StatusCb = (status: string) => void
type FakeChannel = {
  topic: string
  listener: { type: string; opts: Record<string, unknown> } | null
  onEvent: ((payload?: { new?: { key?: unknown } }) => void) | null
  statusCb: StatusCb | null
  on: (type: string, opts: Record<string, unknown>, cb: () => void) => FakeChannel
  subscribe: (cb: StatusCb) => FakeChannel
}

const calls: string[] = []
let channels: FakeChannel[] = []
const removeChannel = vi.fn()
const setAuth = vi.fn(async (_token: string) => { calls.push('setAuth') })
const getSession = vi.fn(async () => {
  calls.push('getSession')
  return { data: { session: { access_token: 'tok-1' } } }
})
// The auth-state listeners the badge registers while its channel joined WITHOUT a user token (#1994).
type AuthListener = (event: string, session: { access_token?: string } | null) => void
let authListeners: AuthListener[] = []
const unsubscribeAuth = vi.fn()
const onAuthStateChange = vi.fn((cb: AuthListener) => {
  authListeners.push(cb)
  return { data: { subscription: { unsubscribe: () => { unsubscribeAuth(); authListeners = authListeners.filter((l) => l !== cb) } } } }
})

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession, onAuthStateChange },
    realtime: { setAuth },
    channel: (topic: string) => {
      const ch: FakeChannel = {
        topic,
        listener: null,
        onEvent: null,
        statusCb: null,
        on(type, opts, cb) { ch.listener = { type, opts }; ch.onEvent = cb; return ch },
        subscribe(cb) { calls.push('subscribe'); ch.statusCb = cb; return ch },
      }
      channels.push(ch)
      return ch
    },
    removeChannel,
  }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy: vi.fn().mockResolvedValue(undefined) }))

// ── fetch control: every call is a deferred the test settles by hand, unless a default is set ──
type Deferred = {
  url: string
  resolve: (n: number) => void
  fail: (status?: number) => void
  raw: (body: unknown, status?: number) => void
  json: ReturnType<typeof vi.fn>
}
let pending: Deferred[] = []
let fetchUrls: string[] = []
const fetchMock = vi.fn((url: string) => {
  fetchUrls.push(url)
  return new Promise<Response>((resolve, reject) => {
    const json = vi.fn()
    pending.push({
      url,
      json,
      raw: (body, status = 200) => {
        json.mockResolvedValue(body)
        resolve({ ok: status < 400, status, json } as unknown as Response)
      },
      resolve: (n) => {
        json.mockResolvedValue({ count: n })
        resolve({ ok: true, status: 200, json } as unknown as Response)
      },
      fail: (status) => {
        if (status === undefined) return reject(new TypeError('network down'))
        json.mockResolvedValue({ error: 'Count unavailable.' })
        resolve({ ok: false, status, json } as unknown as Response)
      },
    })
  })
})
const lastFetch = () => pending[pending.length - 1]

async function flush() { await act(async () => { await vi.advanceTimersByTimeAsync(0) }) }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const channel = () => channels[channels.length - 1]
const status = async (s: string) => { await act(async () => { channel().statusCb?.(s) }) }
const signal = async (key = 'pendingUsers') => { await act(async () => { channel().onEvent?.({ new: { key } }) }); await advance(600) }

/** Mount, let getSession/setAuth/subscribe run, and report SUBSCRIBED. Returns after the reconcile fetch is issued. */
async function mountSubscribed(props: Partial<React.ComponentProps<typeof LiveCountBadge>> = {}) {
  const view = render(<LiveCountBadge initialCount={5} source="pendingUsers" noun="pending" {...props} />)
  await flush()
  await status('SUBSCRIBED')
  await flush()
  return view
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  calls.length = 0
  channels = []
  pending = []
  fetchUrls = []
  removeChannel.mockClear()
  setAuth.mockClear()
  getSession.mockClear()
  authListeners = []
  unsubscribeAuth.mockClear()
  onAuthStateChange.mockClear()
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  _resetAuthLockHangForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('<LiveCountBadge> realtime feeds', () => {
  it.each([
    ['pendingUsers', { event: 'INSERT', schema: 'public', table: 'nav_badge_signals' }],
    ['outGuards', { event: 'INSERT', schema: 'public', table: 'nav_badge_signals' }],
    ['pendingMovements', { event: '*', schema: 'public', table: 'guard_movement_reports' }],
    ['openNcTags', { event: '*', schema: 'public', table: 'non_conforming_tags' }],
  ] as const)('%s listens to %j', async (key, expected) => {
    render(<LiveCountBadge initialCount={1} source={key} />)
    await flush()
    expect(channel().listener).toEqual({ type: 'postgres_changes', opts: expected })
  })

  it('ignores the other key\'s signal on the shared, unfiltered feed', async () => {
    await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    await signal('outGuards')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await signal('pendingUsers')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('never subscribes to profiles or employees', async () => {
    for (const key of ['pendingUsers', 'outGuards'] as const) {
      render(<LiveCountBadge initialCount={1} source={key} />)
      await flush()
    }
    for (const ch of channels) {
      expect(['profiles', 'employees']).not.toContain(ch.listener?.opts.table)
    }
  })

  it('a source with no feed (newWebsiteLeads) opens no channel at all', async () => {
    render(<LiveCountBadge initialCount={1} source="newWebsiteLeads" />)
    await flush()
    expect(channels).toHaveLength(0)
  })

  it('applies the session token with setAuth BEFORE subscribing', async () => {
    render(<LiveCountBadge initialCount={1} source="outGuards" />)
    await flush()
    expect(calls).toEqual(['getSession', 'setAuth', 'subscribe'])
    expect(setAuth).toHaveBeenCalledWith('tok-1')
  })

  it('uses a distinct, unique topic per subscribe', async () => {
    render(<LiveCountBadge initialCount={1} source="outGuards" />)
    render(<LiveCountBadge initialCount={1} source="outGuards" />)
    await flush()
    expect(channels).toHaveLength(2)
    expect(channels[0].topic).not.toBe(channels[1].topic)
  })

  it('subscribes anyway when getSession throws (the poll fallback covers a failing channel)', async () => {
    getSession.mockRejectedValueOnce(new Error('storage denied'))
    render(<LiveCountBadge initialCount={1} source="outGuards" />)
    await flush()
    expect(channels).toHaveLength(1)
    expect(setAuth).not.toHaveBeenCalled()
  })

  it('a getSession that NEVER settles (stuck auth lock) still subscribes after the time box and reads the count', async () => {
    getSession.mockImplementationOnce(() => new Promise(() => {}))
    render(<LiveCountBadge initialCount={1} source="outGuards" />)
    await flush()
    expect(channels).toHaveLength(0) // still waiting inside the time box
    await advance(GET_SESSION_TIMEOUT_MS)
    expect(channels).toHaveLength(1)
    expect(setAuth).not.toHaveBeenCalled()
    await status('SUBSCRIBED')
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1) // the reconcile read happens: the badge is not left frozen
    expect(getAuthLockHangSource()).toBe('realtime') // and the hang is recorded for the reload banner
  })

  it('opens no channel when getSession rejects only AFTER the effect was cleaned up', async () => {
    let rejectSession: (e: Error) => void = () => {}
    getSession.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSession = reject }))
    const { unmount } = render(<LiveCountBadge initialCount={1} source="outGuards" />)
    await flush()
    unmount()
    await act(async () => { rejectSession(new Error('storage denied')) })
    await flush()
    expect(channels).toHaveLength(0)
    expect(calls).not.toContain('subscribe')
  })

  it('removes the channel and stops everything on unmount', async () => {
    const { unmount } = await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    unmount()
    expect(removeChannel).toHaveBeenCalledWith(channel())
    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20)
    expect(fetchMock.mock.calls.length).toBe(before)
  })
})

describe('<LiveCountBadge> reading the count', () => {
  it('refreshes on SUBSCRIBED with no event, from /api/nav/count with the right key and no-store', async () => {
    await mountSubscribed({ source: 'outGuards' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/nav/count?key=outGuards', { cache: 'no-store' })
    lastFetch().resolve(9)
    await flush()
    expect(screen.getByLabelText('9 pending')).toBeInTheDocument()
  })

  it('outGuardsNeedAction also re-reads on a slow poll even with a healthy channel (a status change within the out set sends no signal)', async () => {
    await mountSubscribed({ source: 'outGuardsNeedAction', initialCount: 4 })
    lastFetch().resolve(4)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await advance(300_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    lastFetch().resolve(3)
    await flush()
    expect(screen.getByLabelText('3 pending')).toBeInTheDocument()
  })

  it('a new initialCount from the server re-seeds the badge', async () => {
    const view = await mountSubscribed({ initialCount: 5 })
    lastFetch().resolve(5)
    await flush()
    view.rerender(<LiveCountBadge initialCount={2} source="pendingUsers" noun="pending" />)
    expect(screen.getByLabelText('2 pending')).toBeInTheDocument()
  })

  it('a re-seed from a failed server read (0) is corrected by one strict re-read through the route', async () => {
    const view = await mountSubscribed({ initialCount: 3 })
    lastFetch().resolve(3)
    await flush()
    fetchMock.mockClear()
    view.rerender(<LiveCountBadge initialCount={0} source="pendingUsers" noun="pending" />)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    lastFetch().resolve(3)
    await flush()
    expect(screen.getByLabelText('3 pending')).toBeInTheDocument()
  })

  it('a failed strict re-read after a 0 seed keeps the last confirmed count showing, stale', async () => {
    const view = await mountSubscribed({ initialCount: 3 })
    lastFetch().resolve(3)
    await flush()
    view.rerender(<LiveCountBadge initialCount={0} source="pendingUsers" noun="pending" />)
    await flush()
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('3 pending — may be out of date')).toBeInTheDocument()
  })

  it('a failed seed re-read on a subscribed badge is retried after the base delay', async () => {
    const view = await mountSubscribed({ initialCount: 3 })
    lastFetch().resolve(3)
    await flush()
    fetchMock.mockClear()
    view.rerender(<LiveCountBadge initialCount={0} source="pendingUsers" noun="pending" />)
    await flush()
    lastFetch().fail(500)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await advance(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    lastFetch().resolve(3)
    await flush()
    expect(screen.getByLabelText('3 pending')).toBeInTheDocument()
  })

  it('a successful scheduled poll clears the stale flag a failed seed re-read set (poll branch)', async () => {
    const view = render(<LiveCountBadge initialCount={3} source="newWebsiteLeads" noun="new" />)
    await flush()
    view.rerender(<LiveCountBadge initialCount={4} source="newWebsiteLeads" noun="new" />)
    await flush()
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('4 new — may be out of date')).toBeInTheDocument()
    await advance(60_000)
    lastFetch().resolve(4)
    await flush()
    expect(screen.getByLabelText('4 new')).toBeInTheDocument()
  })

  it('a successful slow poll clears the stale flag a failed seed re-read set (outGuardsNeedAction)', async () => {
    const view = await mountSubscribed({ source: 'outGuardsNeedAction', initialCount: 4 })
    lastFetch().resolve(4)
    await flush()
    view.rerender(<LiveCountBadge initialCount={5} source="outGuardsNeedAction" noun="pending" />)
    await flush()
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('5 pending — may be out of date')).toBeInTheDocument()
    // the seed read's own retries (60s, then 120s later) fail too; the 300s slow poll then lands between retries
    await advance(60_000)
    lastFetch().fail(500)
    await flush()
    await advance(120_000)
    lastFetch().fail(500)
    await flush()
    await advance(120_000)
    lastFetch().resolve(5)
    await flush()
    expect(screen.getByLabelText('5 pending')).toBeInTheDocument()
  })

  it('a failed seed re-read while the fallback poll is running marks the badge stale (the read ran outside the poll loop)', async () => {
    const view = await mountSubscribed({ initialCount: 3 })
    lastFetch().resolve(3)
    await flush()
    await status('CHANNEL_ERROR')
    await flush()
    lastFetch().resolve(3) // the fallback poll confirms 3
    await flush()
    view.rerender(<LiveCountBadge initialCount={0} source="pendingUsers" noun="pending" />)
    await flush()
    lastFetch().fail(500) // the strict re-read fails between two scheduled polls
    await flush()
    expect(screen.getByLabelText('3 pending — may be out of date')).toBeInTheDocument()
  })

  it('a seed re-read that succeeds does not hide a poll that is still failing (poll branch)', async () => {
    const view = render(<LiveCountBadge initialCount={3} source="newWebsiteLeads" noun="new" />)
    await flush()
    await advance(POLL_BASE_MS)
    lastFetch().fail(500)
    await flush()
    await advance(POLL_BASE_MS * 2)
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('3 new — may be out of date')).toBeInTheDocument()
    view.rerender(<LiveCountBadge initialCount={4} source="newWebsiteLeads" noun="new" />)
    await flush()
    lastFetch().resolve(4) // the seed read clears the flag outside the loop
    await flush()
    expect(screen.getByLabelText('4 new')).toBeInTheDocument()
    await advance(300_000)
    lastFetch().fail(500) // the loop is still failing: it already told us "stale" once and will not flip again
    await flush()
    expect(screen.getByLabelText('4 new — may be out of date')).toBeInTheDocument()
  })

  it('a seed re-read that succeeds does not hide a slow poll that is still failing (outGuardsNeedAction)', async () => {
    const view = await mountSubscribed({ source: 'outGuardsNeedAction', initialCount: 4 })
    lastFetch().resolve(4)
    await flush()
    await advance(300_000)
    lastFetch().fail(500)
    await flush()
    await advance(600_000)
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('4 pending — may be out of date')).toBeInTheDocument()
    view.rerender(<LiveCountBadge initialCount={5} source="outGuardsNeedAction" noun="pending" />)
    await flush()
    lastFetch().resolve(5)
    await flush()
    expect(screen.getByLabelText('5 pending')).toBeInTheDocument()
    await advance(1_200_000)
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('5 pending — may be out of date')).toBeInTheDocument()
  })

  it('a seed re-read that succeeds does not hide a fallback poll that is still failing', async () => {
    const view = await mountSubscribed({ initialCount: 3 })
    lastFetch().resolve(3)
    await flush()
    await status('CHANNEL_ERROR')
    await flush()
    lastFetch().fail(500)
    await flush()
    await advance(POLL_BASE_MS * 2)
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('3 pending — may be out of date')).toBeInTheDocument()
    view.rerender(<LiveCountBadge initialCount={4} source="pendingUsers" noun="pending" />)
    await flush()
    lastFetch().resolve(4)
    await flush()
    expect(screen.getByLabelText('4 pending')).toBeInTheDocument()
    await advance(300_000)
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText('4 pending — may be out of date')).toBeInTheDocument()
  })

  it('outGuardsNeedAction goes stale when its slow poll keeps failing while the channel is healthy', async () => {
    await mountSubscribed({ source: 'outGuardsNeedAction', initialCount: 4 })
    lastFetch().resolve(4)
    await flush()
    for (let i = 0; i < 3; i++) {
      await advance(2_000_000)
      lastFetch().fail(500)
      await flush()
    }
    expect(screen.getByLabelText('4 pending — may be out of date')).toBeInTheDocument()
  })

  it('refreshes again on a RE-subscribe with no event (a change during a disconnect)', async () => {
    await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await status('SUBSCRIBED') // rejoin: no postgres_changes event arrived
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    lastFetch().resolve(8)
    await flush()
    expect(screen.getByLabelText('8 pending')).toBeInTheDocument()
  })

  it('a signal triggers a (debounced) read and the number updates in place', async () => {
    await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    await act(async () => { channel().onEvent?.({ new: { key: 'pendingUsers' } }); channel().onEvent?.({ new: { key: 'pendingUsers' } }); channel().onEvent?.({ new: { key: 'pendingUsers' } }) })
    expect(fetchMock).toHaveBeenCalledTimes(1) // still inside the 600 ms debounce
    await advance(600)
    expect(fetchMock).toHaveBeenCalledTimes(2) // a burst of three = one read
    lastFetch().resolve(6)
    await flush()
    expect(screen.getByLabelText('6 pending')).toBeInTheDocument()
  })

  it('always consumes the response body, success or failure', async () => {
    await mountSubscribed()
    const first = lastFetch()
    first.resolve(5)
    await flush()
    expect(first.json).toHaveBeenCalledTimes(1)

    await signal()
    const second = lastFetch()
    second.fail(500)
    await flush()
    expect(second.json).toHaveBeenCalledTimes(1)
  })

  describe('single flight', () => {
    it('a signal during an in-flight read causes exactly ONE trailing read, and its answer is the final count', async () => {
      await mountSubscribed()
      const first = lastFetch()
      await signal() // lands while `first` is still out
      await signal() // and another
      expect(fetchMock).toHaveBeenCalledTimes(1) // never two requests in flight

      first.resolve(11) // the slow, now-outdated answer
      await flush()
      expect(fetchMock).toHaveBeenCalledTimes(2) // exactly one trailing read for both signals
      // the outdated answer is not shown while the trailing read is on its way
      expect(screen.getByLabelText('5 pending')).toBeInTheDocument()

      lastFetch().resolve(12)
      await flush()
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(screen.getByLabelText('12 pending')).toBeInTheDocument()
    })

    it('a slow first response can never win over the trailing one', async () => {
      await mountSubscribed()
      const first = lastFetch()
      await signal()
      // the trailing request cannot even start until the first one is done
      await advance(5_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      first.resolve(1) // arrives late with an old value
      await flush()
      lastFetch().resolve(20)
      await flush()
      expect(screen.getByLabelText('20 pending')).toBeInTheDocument()
      expect(screen.queryByLabelText('1 pending')).toBeNull()
    })
  })

  describe('failed reads', () => {
    it('a 500 keeps the last count, marks the badge stale, and a retry with NO event recovers it', async () => {
      await mountSubscribed()
      lastFetch().resolve(7)
      await flush()
      expect(screen.getByLabelText('7 pending')).toBeInTheDocument()

      await signal()
      lastFetch().fail(500)
      await flush()
      const stale = screen.getByLabelText(/7 pending — may be out of date/)
      expect(stale.className).toContain('bg-slate-100')

      // no further event: the backoff retry alone must go and read it again
      await advance(POLL_BASE_MS)
      expect(fetchMock).toHaveBeenCalledTimes(3)
      lastFetch().resolve(9)
      await flush()
      const fresh = screen.getByLabelText('9 pending')
      expect(fresh.className).toContain('bg-red-600')
    })

    it('keeps retrying with a doubling delay until a read succeeds', async () => {
      await mountSubscribed()
      lastFetch().fail(500) // the SUBSCRIBED reconcile itself fails
      await flush()
      expect(screen.getByLabelText(/may be out of date/)).toBeInTheDocument()

      await advance(POLL_BASE_MS - 1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await advance(1) // retry 1 at +60 s
      expect(fetchMock).toHaveBeenCalledTimes(2)
      lastFetch().fail() // network error this time

      await flush()
      await advance(POLL_BASE_MS * 2 - 1)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await advance(1) // retry 2 at +120 s
      expect(fetchMock).toHaveBeenCalledTimes(3)
      lastFetch().resolve(4)
      await flush()
      expect(screen.getByLabelText('4 pending')).toBeInTheDocument()

      await advance(POLL_BASE_MS * 10) // recovered: no more retries
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('one failed read is one failure however many callers joined it: the first retry is at the BASE delay', async () => {
      await mountSubscribed() // the SUBSCRIBED reconcile read is out
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await signal() // a signal's debounce fires meanwhile and joins the same flight
      expect(fetchMock).toHaveBeenCalledTimes(1)
      lastFetch().fail(500)
      await flush()
      expect(screen.getByLabelText(/may be out of date/)).toBeInTheDocument()

      await advance(POLL_BASE_MS - 1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await advance(1) // counted twice, this retry would have waited until +120 s
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('a 200 whose body has no numeric count is a failure, not a zero', async () => {
      await mountSubscribed()
      lastFetch().resolve(7)
      await flush()
      await signal()
      lastFetch().raw({ count: '3' }) // a string is not a count
      await flush()
      expect(screen.getByLabelText(/7 pending — may be out of date/)).toBeInTheDocument()
    })

    it('a 403 (signed out / not an admin) is a failure too, and keeps the number', async () => {
      await mountSubscribed()
      lastFetch().resolve(7)
      await flush()
      await signal()
      lastFetch().fail(403)
      await flush()
      expect(screen.getByLabelText(/7 pending — may be out of date/)).toBeInTheDocument()
    })
  })
})

describe('<LiveCountBadge> channel failure falls back to the poll', () => {
  it.each(['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'])('%s starts the backoff poll', async (s) => {
    await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await status(s)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2) // catch-up read right away: events may have been missed
    lastFetch().resolve(6)
    await flush()
    await advance(POLL_BASE_MS)
    expect(fetchMock).toHaveBeenCalledTimes(3) // and the 60 s cadence
    expect(screen.getByLabelText('6 pending')).toBeInTheDocument()
  })

  it('goes stale after two failed polls and recovers when the channel rejoins', async () => {
    await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    await status('CHANNEL_ERROR')
    await flush()
    lastFetch().fail(500) // catch-up read fails
    await flush()
    await advance(POLL_BASE_MS * 2) // backed-off second attempt
    lastFetch().fail(500)
    await flush()
    expect(screen.getByLabelText(/5 pending — may be out of date/)).toBeInTheDocument()

    await status('SUBSCRIBED') // the library rejoined
    await flush()
    lastFetch().resolve(8)
    await flush()
    expect(screen.getByLabelText('8 pending')).toBeInTheDocument()
    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20) // poll stopped: nothing more
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('a successful poll clears the stale flag an earlier failed realtime read set', async () => {
    await mountSubscribed()
    lastFetch().resolve(7)
    await flush()
    await signal()
    lastFetch().fail(500) // the realtime-triggered read fails -> stale
    await flush()
    expect(screen.getByLabelText(/7 pending — may be out of date/)).toBeInTheDocument()

    await status('CHANNEL_ERROR') // the channel then drops: the poll takes over
    await flush()
    lastFetch().resolve(9) // and its very first read succeeds
    await flush()
    const fresh = screen.getByLabelText('9 pending')
    expect(fresh.className).toContain('bg-red-600')
    expect(screen.queryByLabelText(/may be out of date/)).toBeNull()
  })

  it('does not start a second poll for a second error', async () => {
    await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    await status('CHANNEL_ERROR')
    await status('TIMED_OUT')
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2) // one catch-up read, not two
  })
})

// ── #1994: a channel that joined WITHOUT a user token must keep the fallback poll alive ──────────────────────────
// realtime-js joins on the anon key when the socket holds no token; the join reports SUBSCRIBED but RLS then drops every
// event, so SUBSCRIBED must not stop the poll until the token has been applied with setAuth AND a channel that joined WITH
// it reports SUBSCRIBED. realtime-js only pushes access_token to a channel that is already joined, so a token that lands
// later cannot upgrade the channel that is there: the badge rebuilds it and trusts only the new channel's SUBSCRIBED.
describe('<LiveCountBadge> a channel that joined without a user token (#1994)', () => {
  const stuckSession = () => getSession.mockImplementationOnce(() => new Promise(() => {}))
  const emitAuth = async (event: string, token: string | null) => {
    await act(async () => { for (const l of [...authListeners]) l(event, token ? { access_token: token } : null) })
    await flush()
  }
  /** Mount with a stuck getSession, wait out the time box, report SUBSCRIBED; the first (poll) read is out. */
  async function mountUnauthenticated(source: 'pendingUsers' | 'outGuards' | 'pendingMovements' | 'openNcTags' = 'pendingUsers') {
    stuckSession()
    const view = render(<LiveCountBadge initialCount={5} source={source} />)
    await flush()
    await advance(GET_SESSION_TIMEOUT_MS)
    await status('SUBSCRIBED')
    await flush()
    return view
  }

  it.each(['pendingUsers', 'outGuards', 'pendingMovements', 'openNcTags'] as const)(
    '%s: SUBSCRIBED does not stop the poll, which keeps firing on its cadence',
    async (key) => {
      await mountUnauthenticated(key)
      expect(setAuth).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      lastFetch().resolve(5)
      await flush()
      await advance(POLL_BASE_MS)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      lastFetch().resolve(6)
      await flush()
      await advance(POLL_BASE_MS)
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(screen.getByLabelText('6 pending')).toBeInTheDocument()
    },
  )

  it('a rejoin (SUBSCRIBED again) while still unauthenticated does not stop the poll either', async () => {
    await mountUnauthenticated()
    lastFetch().resolve(5)
    await flush()
    await status('SUBSCRIBED')
    await flush()
    await advance(POLL_BASE_MS)
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('when the token lands later: setAuth gets it, the channel is rebuilt, and only the NEW channel\'s SUBSCRIBED stops the poll (one reconcile read)', async () => {
    await mountUnauthenticated()
    lastFetch().resolve(5)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const first = channel()

    await emitAuth('TOKEN_REFRESHED', 'tok-late')
    expect(setAuth).toHaveBeenCalledWith('tok-late')
    expect(removeChannel).toHaveBeenCalledWith(first) // the anon join is torn down
    expect(channels).toHaveLength(2)
    expect(channel()).not.toBe(first)
    expect(calls.slice(-2)).toEqual(['setAuth', 'subscribe']) // the new channel is created AFTER the token is on the socket
    expect(fetchMock).toHaveBeenCalledTimes(1) // no early reconcile: nothing is trusted yet
    await advance(POLL_BASE_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2) // still polling until the new channel joins
    lastFetch().resolve(5)
    await flush()

    await status('SUBSCRIBED') // the rebuilt channel
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(3) // the reconcile read
    lastFetch().resolve(9)
    await flush()
    expect(screen.getByLabelText('9 pending')).toBeInTheDocument()

    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20)
    expect(fetchMock.mock.calls.length).toBe(before) // the poll is stopped
    expect(unsubscribeAuth).toHaveBeenCalledTimes(1) // and the auth listener is gone
  })

  it('an auth event WITHOUT a token (signed out) neither applies anything nor stops the poll', async () => {
    await mountUnauthenticated()
    lastFetch().resolve(5)
    await flush()
    await emitAuth('SIGNED_OUT', null)
    expect(setAuth).not.toHaveBeenCalled()
    await advance(POLL_BASE_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('the poll is only stopped once setAuth has RESOLVED (a failing setAuth keeps it running and retries on the next event)', async () => {
    await mountUnauthenticated()
    lastFetch().resolve(5)
    await flush()
    setAuth.mockRejectedValueOnce(new Error('socket closed'))
    await emitAuth('TOKEN_REFRESHED', 'tok-a')
    await advance(POLL_BASE_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2) // still polling
    lastFetch().resolve(5)
    await flush()
    await emitAuth('TOKEN_REFRESHED', 'tok-b')
    expect(setAuth).toHaveBeenLastCalledWith('tok-b')
    expect(channels).toHaveLength(2) // rebuilt only once setAuth succeeded
    expect(fetchMock).toHaveBeenCalledTimes(2) // nothing is reconciled before the new channel joins
    await status('SUBSCRIBED')
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(3) // the reconcile read
    lastFetch().resolve(1)
    await flush()
    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20)
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('a token that lands while the old channel is errored (never joined) rebuilds it: the poll keeps running until the rebuilt channel joins', async () => {
    stuckSession()
    render(<LiveCountBadge initialCount={5} source="pendingUsers" />)
    await flush()
    await advance(GET_SESSION_TIMEOUT_MS)
    await status('CHANNEL_ERROR') // never joined
    await flush()
    lastFetch().resolve(5)
    await flush()
    await emitAuth('SIGNED_IN', 'tok-late')
    expect(channels).toHaveLength(2) // the late token rebuilt the channel
    await advance(POLL_BASE_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2) // still polling: the rebuilt channel has not joined yet
    await status('SUBSCRIBED') // the rebuilt channel joined, now with the token: the normal path
    await flush()
    lastFetch().resolve(7)
    await flush()
    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20)
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('a token that lands while the first channel is still joining: the old join is never trusted, the poll waits for the new channel', async () => {
    stuckSession()
    render(<LiveCountBadge initialCount={5} source="pendingUsers" />)
    await flush()
    await advance(GET_SESSION_TIMEOUT_MS)
    const first = channel() // joined anonymously, no status reported yet
    const firstStatus = first.statusCb!
    await emitAuth('SIGNED_IN', 'tok-late')
    expect(removeChannel).toHaveBeenCalledWith(first)
    expect(channels).toHaveLength(2)
    expect(calls.slice(-2)).toEqual(['setAuth', 'subscribe'])
    await act(async () => { firstStatus('SUBSCRIBED') }) // the anon join acks late: ignored
    await flush()
    expect(fetchMock).not.toHaveBeenCalled() // neither a reconcile nor a "live" claim
    await status('SUBSCRIBED') // the rebuilt channel joined with the token
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1) // its reconcile read
    lastFetch().resolve(8)
    await flush()
    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20)
    expect(fetchMock.mock.calls.length).toBe(before) // live, no poll
  })

  it('after a late-auth rebuild exactly one channel is alive; unmounting removes the survivor and stops the auth watcher', async () => {
    stuckSession()
    const { unmount } = render(<LiveCountBadge initialCount={5} source="pendingUsers" />)
    await flush()
    await advance(GET_SESSION_TIMEOUT_MS)
    const first = channel()
    await emitAuth('SIGNED_IN', 'tok-late')
    const second = channel()
    expect(removeChannel.mock.calls.map((c) => c[0])).toEqual([first])
    await status('SUBSCRIBED')
    await flush()
    lastFetch().resolve(5)
    await flush()
    unmount()
    expect(removeChannel.mock.calls.map((c) => c[0])).toEqual([first, second])
    expect(authListeners).toHaveLength(0)
  })

  it('normal path unchanged: a token at subscribe means SUBSCRIBED stops the poll and no auth listener is registered', async () => {
    await mountSubscribed()
    lastFetch().resolve(5)
    await flush()
    expect(onAuthStateChange).not.toHaveBeenCalled()
    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20)
    expect(fetchMock.mock.calls.length).toBe(before)
  })

  it('unmounting while unauthenticated clears the poll and the auth listener', async () => {
    const { unmount } = await mountUnauthenticated()
    lastFetch().resolve(5)
    await flush()
    expect(authListeners).toHaveLength(1)
    unmount()
    expect(unsubscribeAuth).toHaveBeenCalledTimes(1)
    expect(authListeners).toHaveLength(0)
    const before = fetchMock.mock.calls.length
    await advance(POLL_BASE_MS * 20)
    expect(fetchMock.mock.calls.length).toBe(before)
    await emitAuth('TOKEN_REFRESHED', 'tok-late') // nobody is listening any more
    expect(setAuth).not.toHaveBeenCalled()
  })
})
