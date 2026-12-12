import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'

// One unread count for the bell, the tab badges and the home Inbox card.
// These tests pin: a single head-only exact-count poll shared by every
// consumer, the viewer-only filter, optimistic ops laid over the confirmed
// count (fail() restores it even when the re-read fails too; commit() holds
// until a poll that started after it lands), out-of-order poll responses
// ignored, a failed poll keeping the last value, and the 60s / focus /
// visibility refreshes.

const mocks = vi.hoisted(() => ({
  eqCalls: [] as unknown[][],
  isCalls: [] as unknown[][],
  selectCalls: [] as unknown[][],
  tables: [] as string[],
  reads: 0,
  // Each read resolves to the next queued result (or the default).
  queue: [] as Promise<unknown>[],
  fallback: { count: 5, error: null } as unknown,
}))

function makeClient() {
  return {
    from: (table: string) => {
      mocks.reads++
      mocks.tables.push(table)
      const q: Record<string, unknown> = {}
      q.select = (...args: unknown[]) => { mocks.selectCalls.push(args); return q }
      q.eq = (...args: unknown[]) => { mocks.eqCalls.push(args); return q }
      q.is = (...args: unknown[]) => { mocks.isCalls.push(args); return q }
      const result = mocks.queue.shift() ?? Promise.resolve(mocks.fallback)
      q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => result.then(resolve, reject)
      return q
    },
  }
}
vi.mock('@/lib/supabase/client', () => ({ createClient: () => makeClient() }))

import { UnreadNotificationsProvider, useUnreadNotifications } from '../UnreadNotificationsProvider'

function Probe({ name }: { name: string }) {
  const { unread } = useUnreadNotifications()
  return <span data-testid={name}>{unread === null ? 'null' : unread}</span>
}
let api: ReturnType<typeof useUnreadNotifications>
function Api() { api = useUnreadNotifications(); return null }

const flush = () => act(async () => { await Promise.resolve() })

function mount() {
  return render(
    <UnreadNotificationsProvider userId="viewer-1">
      <Probe name="a" />
      <Probe name="b" />
      <Api />
    </UnreadNotificationsProvider>,
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  mocks.eqCalls.length = 0
  mocks.isCalls.length = 0
  mocks.selectCalls.length = 0
  mocks.tables.length = 0
  mocks.reads = 0
  mocks.queue.length = 0
  mocks.fallback = { count: 5, error: null }
})
afterEach(() => { vi.useRealTimers() })

describe('UnreadNotificationsProvider', () => {
  it('polls once for every consumer and counts only the viewer\'s unread, undismissed rows', async () => {
    mount()
    expect(screen.getByTestId('a').textContent).toBe('null')
    await flush()
    expect(mocks.reads).toBe(1)
    expect(screen.getByTestId('a').textContent).toBe('5')
    expect(screen.getByTestId('b').textContent).toBe('5')
    expect(mocks.tables).toEqual(['supervisor_notifications'])
    // A count, not rows: head-only with an exact count.
    expect(mocks.selectCalls).toEqual([['id', { count: 'exact', head: true }]])
    expect(mocks.eqCalls).toEqual([['recipient_user_id', 'viewer-1']])
    expect(mocks.isCalls).toEqual([['read_at', null], ['dismissed_at', null]])
  })

  it('an op shows its change at once: a delta clamped at 0, or zero', async () => {
    mount()
    await flush()
    await act(async () => { api.begin({ delta: -1 }) })
    expect(screen.getByTestId('a').textContent).toBe('4')
    await act(async () => { api.begin({ delta: -10 }) })
    expect(screen.getByTestId('b').textContent).toBe('0')
    await act(async () => { api.begin({ delta: 3 }) })
    expect(screen.getByTestId('a').textContent).toBe('3')
    await act(async () => { api.begin({ zero: true }) })
    expect(screen.getByTestId('a').textContent).toBe('0')
  })

  // Codex P2 (#1321 adversarial): "Mark all read" offline used to set the
  // SHARED number to 0 and leave it there — the follow-up poll failed too, so
  // every tab badge, the home Inbox card and the PWA app badge said 0 while
  // the supervisor still had 5 unread.
  it('fail() puts the count back even when the recovery poll fails too', async () => {
    mount()
    await flush()
    let op!: ReturnType<typeof api.begin>
    await act(async () => { op = api.begin({ zero: true }) })
    expect(screen.getByTestId('a').textContent).toBe('0')
    mocks.queue.push(Promise.reject(new Error('offline')))
    await act(async () => { op.fail() })
    expect(screen.getByTestId('a').textContent).toBe('5') // straight away
    await flush()
    expect(mocks.reads).toBe(2) // fail() re-read…
    expect(screen.getByTestId('a').textContent).toBe('5') // …which failed: still the pre-op value
    expect(screen.getByTestId('b').textContent).toBe('5')
  })

  it('fail() of a mark-one op restores just that one', async () => {
    mount()
    await flush()
    let one!: ReturnType<typeof api.begin>
    await act(async () => { one = api.begin({ delta: -1 }) })
    await act(async () => { api.begin({ delta: -1 }) })
    expect(screen.getByTestId('a').textContent).toBe('3')
    mocks.queue.push(Promise.resolve({ count: null, error: { message: 'offline' } }))
    await act(async () => { one.fail() })
    await flush()
    expect(screen.getByTestId('a').textContent).toBe('4')
  })

  it('commit() holds the change until a poll that started after it lands — no flicker back up', async () => {
    mount()
    await flush()
    // A poll already in flight when the write lands: it may predate the write.
    let releaseOld!: (v: unknown) => void
    mocks.queue.push(new Promise((r) => { releaseOld = r }))
    await act(async () => { api.refresh() })
    let op!: ReturnType<typeof api.begin>
    await act(async () => { op = api.begin({ zero: true }) })
    // commit() re-reads; hold that poll so the old one can land first.
    let releaseNew!: (v: unknown) => void
    mocks.queue.push(new Promise((r) => { releaseNew = r }))
    await act(async () => { op.commit() })
    expect(mocks.reads).toBe(3)
    expect(screen.getByTestId('a').textContent).toBe('0')
    await act(async () => { releaseOld({ count: 5, error: null }) })
    expect(screen.getByTestId('a').textContent).toBe('0') // the old poll can't undo it
    await act(async () => { releaseNew({ count: 0, error: null }) })
    expect(screen.getByTestId('a').textContent).toBe('0')
    // The op is gone now: the next poll's number shows as-is.
    mocks.fallback = { count: 2, error: null }
    await act(async () => { api.refresh() })
    await flush()
    expect(screen.getByTestId('a').textContent).toBe('2')
  })

  it('commit() keeps the change when its own poll fails', async () => {
    mount()
    await flush()
    let op!: ReturnType<typeof api.begin>
    await act(async () => { op = api.begin({ delta: -1 }) })
    mocks.queue.push(Promise.reject(new Error('offline')))
    await act(async () => { op.commit() })
    await flush()
    expect(screen.getByTestId('a').textContent).toBe('4')
  })

  it('settling an op twice does nothing more', async () => {
    mount()
    await flush()
    let op!: ReturnType<typeof api.begin>
    await act(async () => { op = api.begin({ delta: -1 }) })
    await act(async () => { op.fail() })
    await act(async () => { op.commit() })
    await act(async () => { op.fail() })
    await flush()
    expect(mocks.reads).toBe(2)
    expect(screen.getByTestId('a').textContent).toBe('5')
  })

  it('refresh re-reads the count now', async () => {
    mount()
    await flush()
    mocks.fallback = { count: 2, error: null }
    await act(async () => { api.refresh() })
    await flush()
    expect(mocks.reads).toBe(2)
    expect(screen.getByTestId('a').textContent).toBe('2')
  })

  it('keeps the last value when a poll fails (error result or rejection)', async () => {
    mount()
    await flush()
    mocks.queue.push(Promise.resolve({ count: null, error: { message: 'boom' } }))
    await act(async () => { api.refresh() })
    await flush()
    expect(screen.getByTestId('a').textContent).toBe('5')
    mocks.queue.push(Promise.reject(new Error('offline')))
    await act(async () => { api.refresh() })
    await flush()
    expect(mocks.reads).toBe(3)
    expect(screen.getByTestId('a').textContent).toBe('5')
  })

  it('polls again every 60s and when the window regains focus', async () => {
    mount()
    await flush()
    expect(mocks.reads).toBe(1)
    await act(async () => { vi.advanceTimersByTime(60_000) })
    expect(mocks.reads).toBe(2)
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(mocks.reads).toBe(3)
  })

  describe('while the tab is hidden', () => {
    let hidden = false
    beforeEach(() => {
      hidden = false
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    })
    afterEach(() => { Reflect.deleteProperty(document, 'hidden') })

    it('skips the 60s poll and catches up the moment the tab is visible again', async () => {
      mount()
      await flush()
      expect(mocks.reads).toBe(1)
      hidden = true
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { vi.advanceTimersByTime(120_000) })
      expect(mocks.reads).toBe(1)
      hidden = false
      mocks.fallback = { count: 9, error: null }
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await flush()
      expect(mocks.reads).toBe(2)
      expect(screen.getByTestId('a').textContent).toBe('9')
    })
  })

  it('a slow poll cannot overwrite a newer optimistic value', async () => {
    mount()
    await flush()
    let release!: (v: unknown) => void
    mocks.queue.push(new Promise((r) => { release = r }))
    await act(async () => { api.refresh() })
    await act(async () => { api.begin({ delta: -1 }) }) // 5 → 4 while the poll (which will say 5) is in flight
    await act(async () => { release({ count: 5, error: null }) })
    expect(screen.getByTestId('a').textContent).toBe('4')
  })

  it('ignores a poll response that lands after a later-started one', async () => {
    mount()
    await flush()
    let releaseFirst!: (v: unknown) => void
    let releaseSecond!: (v: unknown) => void
    mocks.queue.push(new Promise((r) => { releaseFirst = r }))
    mocks.queue.push(new Promise((r) => { releaseSecond = r }))
    await act(async () => { api.refresh() })
    await act(async () => { api.refresh() })
    await act(async () => { releaseSecond({ count: 7, error: null }) })
    expect(screen.getByTestId('a').textContent).toBe('7')
    await act(async () => { releaseFirst({ count: 1, error: null }) })
    expect(screen.getByTestId('a').textContent).toBe('7')
  })

  // Codex P2 / Fable P3 (#1321 final pass): confirmed + ops used to survive a
  // viewer change, so user A's pending "Mark all read" zeroed user B's badges.
  it("starts from nothing for a different viewer, even with the last viewer's op still pending", async () => {
    const tree = (userId: string) => (
      <UnreadNotificationsProvider userId={userId}>
        <Probe name="a" />
        <Api />
      </UnreadNotificationsProvider>
    )
    const { rerender } = render(tree('viewer-1'))
    await flush()
    let op!: ReturnType<typeof api.begin>
    await act(async () => { op = api.begin({ zero: true }) }) // viewer-1 marks all read; still in flight
    expect(screen.getByTestId('a').textContent).toBe('0')
    let release!: (v: unknown) => void
    mocks.queue.push(new Promise((r) => { release = r }))
    rerender(tree('viewer-2'))
    // Not viewer-1's number (5, or the optimistic 0) while viewer-2's count loads.
    expect(screen.getByTestId('a').textContent).toBe('null')
    expect(mocks.eqCalls.at(-1)).toEqual(['recipient_user_id', 'viewer-2'])
    await act(async () => { release({ count: 3, error: null }) })
    expect(screen.getByTestId('a').textContent).toBe('3')
    // viewer-1's write settles late: it must not touch viewer-2's count.
    await act(async () => { op.commit() })
    await flush()
    expect(screen.getByTestId('a').textContent).toBe('5') // the re-poll's answer (fallback), no zero overlay
  })

  it('renders null (not 0) outside the provider so callers can fall back', () => {
    render(<Probe name="solo" />)
    expect(screen.getByTestId('solo').textContent).toBe('null')
  })
})
