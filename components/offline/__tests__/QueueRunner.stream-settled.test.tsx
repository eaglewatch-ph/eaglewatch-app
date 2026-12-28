/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { LocalSession } from '@/lib/offline/local-session'

// Replaying a queued report is a Server Action, which re-renders the page
// from the router. Dispatched while the page is still streaming in, it makes
// React render the unrevealed parts on the client and the server's copy then
// stays as duplicate DOM — so the replay waits for the stream to settle.
//
// Fable F1: the runner takes the user from the session cookie at each drain; it never calls getSession().

const s = vi.hoisted(() => ({ session: { kind: 'user', id: 'u1' } as LocalSession, getSession: vi.fn(), pathname: '/dashboard' }))
vi.mock('next/navigation', () => ({ usePathname: () => s.pathname }))
const runQueueOnce = vi.fn(async (_deps: object) => ({ ran: true, recheckAt: null as number | null }))
vi.mock('@/lib/offline/run-queue', () => ({ runQueueOnce: (d: object) => runQueueOnce(d) }))
vi.mock('@/lib/offline/register-handlers', () => ({}))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => s.session }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getSession: s.getSession } }) }))
let settle: () => void = () => {}
vi.mock('@/lib/ui/stream-settled', () => ({
  whenStreamSettled: () => new Promise<void>((resolve) => { settle = resolve }),
}))

import QueueRunner from '../QueueRunner'
import PausedOnMovedCheck from '@/components/PausedOnMovedCheck'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'
import { resetSignedOutLatchForTests, sendNotice } from '@/lib/offline/notices'

beforeEach(() => { s.session = { kind: 'user', id: 'u1' }; runQueueOnce.mockClear(); s.getSession.mockClear() })
afterEach(() => { cleanup(); resetSignedOutLatchForTests() })

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

describe('QueueRunner', () => {
  it('replays the queue only once the page has finished streaming in', async () => {
    render(<QueueRunner />)
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect(runQueueOnce).not.toHaveBeenCalled()
    await act(async () => { settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
  })

  it('no getSession call: it drains under the cookie user at each event', async () => {
    render(<QueueRunner />)
    await act(async () => { settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
    // A different readable user at the next event is still just "a user": runQueueOnce gates per item.
    s.session = { kind: 'user', id: 'u2' }
    await act(async () => { window.dispatchEvent(new Event(QUEUE_RETRY_EVENT)); settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
    // Unreadable or signed-out cookie: nothing to drain.
    s.session = { kind: 'unknown' }
    await act(async () => { window.dispatchEvent(new Event('online')); settle() })
    s.session = { kind: 'signed-out' }
    await act(async () => { window.dispatchEvent(new Event('online')); settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
    expect(s.getSession).not.toHaveBeenCalled()
  })

  it('a signing-out notice stops draining for that user', async () => {
    render(<QueueRunner />)
    await act(async () => { settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
    await act(async () => { sendNotice({ kind: 'signing-out', userId: 'u1', attemptId: 'a1' }) })
    await flush()
    await act(async () => { window.dispatchEvent(new Event(QUEUE_RETRY_EVENT)); settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
  })

  it('a sign-out that failed in another tab (sign-out-cancelled) lets this tab drain again (R1-B3)', async () => {
    render(<QueueRunner />)
    await act(async () => { settle() })
    await act(async () => { sendNotice({ kind: 'signing-out', userId: 'u1', attemptId: 'a1' }) })
    await flush()
    await act(async () => { window.dispatchEvent(new Event(QUEUE_RETRY_EVENT)); settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
    await act(async () => { sendNotice({ kind: 'sign-out-cancelled', userId: 'u1', attemptId: 'a1' }) })
    await flush()
    await act(async () => { window.dispatchEvent(new Event(QUEUE_RETRY_EVENT)); settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
  })

  it('releasing the latch restarts the drain it blocked, with no retry or online event (R2-F1)', async () => {
    render(<QueueRunner />)
    await act(async () => { settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
    await act(async () => { sendNotice({ kind: 'signing-out', userId: 'u1', attemptId: 'a1' }) })
    await flush()
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
    await act(async () => { sendNotice({ kind: 'sign-out-cancelled', userId: 'u1', attemptId: 'a1' }) })
    await flush()
    await act(async () => { settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(2)
  })
})

// #397: while /dashboard/moved asks "Is this you?", nothing may be replayed for the account signed in there.
describe('QueueRunner inside PausedOnMovedCheck', () => {
  const tree = () => <PausedOnMovedCheck><QueueRunner /></PausedOnMovedCheck>

  it('replays nothing on the moved-phone question, then drains on the next page', async () => {
    s.pathname = '/dashboard/moved'
    const { rerender } = render(tree())
    await act(async () => { settle() })
    await act(async () => { window.dispatchEvent(new Event('online')); settle() })
    await act(async () => { window.dispatchEvent(new Event(QUEUE_RETRY_EVENT)); settle() })
    expect(runQueueOnce).not.toHaveBeenCalled()
    s.pathname = '/dashboard/reports/guard'
    rerender(tree())
    await act(async () => { settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
  })

  it('pauses only that exact page', async () => {
    s.pathname = '/dashboard/moved-something'
    render(tree())
    await act(async () => { settle() })
    expect(runQueueOnce).toHaveBeenCalledTimes(1)
  })
})
