import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import type { ReactNode, MouseEvent } from 'react'

// markNotificationRead / markNotificationDismissed no longer revalidatePath(): InboxList renders an optimistic
// OVERLAY over the server props (never a seed-once copy). Every settle drops the overlay entry and repaints once:
// success (server agrees), returned { error } (row / unread state comes back + message), rejection (PR B message +
// breadcrumb; the write may have landed). A <Link> click marks read while NAVIGATING: the navigation renders the
// destination, so that path never refreshes.
const { refresh, breadcrumb, markRead, dismiss, emit, real } = vi.hoisted(() => ({
  refresh: vi.fn(), breadcrumb: vi.fn(), markRead: vi.fn(), dismiss: vi.fn(), emit: vi.fn(),
  // The REAL emit, so the inbox's own emit travels the real event path to its own subscriber.
  real: { emit: (() => {}) as () => void },
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
// Every settle tells the header bell (it stays mounted across portal navigation, so even a navigating click must).
// Only the emit is spied (it still delegates to the real one); subscribe is the real module's.
vi.mock('@/lib/notifications/supervisor-bell-events', async () => {
  const actual = await vi.importActual<typeof import('@/lib/notifications/supervisor-bell-events')>('@/lib/notifications/supervisor-bell-events')
  real.emit = actual.emitSupervisorBellChange
  return { ...actual, emitSupervisorBellChange: emit }
})
vi.mock('../actions', () => ({ markNotificationRead: markRead, markNotificationDismissed: dismiss }))
// jsdom cannot navigate: render a plain anchor whose default action is suppressed.
vi.mock('next/link', () => ({
  default: ({ href, onClick, children, className }: { href: string; onClick?: (e: MouseEvent) => void; children: ReactNode; className?: string }) => (
    <a href={href} className={className} onClick={(e) => { onClick?.(e); e.preventDefault() }}>{children}</a>
  ),
}))

import { InboxList, type InboxNotification } from '../InboxList'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'

const NOW = Date.parse('2026-10-06T00:00:00Z')
const mk = (id: string, over: Partial<InboxNotification> = {}): InboxNotification => ({
  id, kind: 'generic.note', priority: 'medium', title: `Title ${id}`, body: '', payload: {},
  read_at: null, dismissed_at: null, detachment_id: null, detachment_name: null, topic: null,
  created_at: '2026-10-05T23:00:00Z', ...over,
})
const A = mk('a')
const B = mk('b')
const LINKED = mk('l', { kind: 'dar.submitted', detachment_id: 'det-1', payload: { work_date: '2026-10-05' } })

const MSG_ERR = "Couldn't update the notification — try again."
const MSG_REJ = 'Update failed — check your connection and try again. It may already be saved.'
const ui = (items: InboxNotification[]) => <InboxList items={items} nowMs={NOW} />
const rowOf = (title: string) => screen.queryByText(title)
// settle() removes the overlay entry and refreshes inside startTransition, while the message is set outside it, so
// React may commit the message BEFORE the deferred overlay removal. Awaiting the message therefore proves nothing about
// the rows: wait for the overlay-removal result itself (waitFor), and flush pending React work before any assertion
// that something STAYS absent.
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.resetAllMocks(); emit.mockImplementation(() => real.emit()); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
// Something ELSE (the header bell, another tab) announces a change.
const elsewhere = () => act(async () => { real.emit() })

describe('InboxList.onDismiss — optimistic overlay, one repaint', () => {
  it('ok: row hides at once, refresh x1 on settle, and the rerendered server props decide', async () => {
    const d = deferred<{ ok: true }>()
    dismiss.mockReturnValue(d.promise)
    const { rerender } = render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    expect(dismiss).toHaveBeenCalledWith('a')
    expect(rowOf('Title a')).toBeNull()            // overlay applied while the action is in flight
    expect(refresh).not.toHaveBeenCalled()
    d.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    rerender(ui([B]))                               // server now agrees: the loader (page.tsx) filters dismissed rows out, so a dismissed row is ABSENT from the props, never present with dismissed_at set
    expect(rowOf('Title a')).toBeNull()
    expect(rowOf('Title b')).not.toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error }: row comes back, message shown, refresh x1', async () => {
    dismiss.mockResolvedValue({ error: 'RLS said no' })
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    expect(rowOf('Title a')).toBeNull()
    await screen.findByText(MSG_ERR)
    expect(screen.queryByText(/RLS said no/)).toBeNull()
    await waitFor(() => expect(rowOf('Title a')).not.toBeNull())   // overlay removal lands in the transition, after the message
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects: PR B message, breadcrumb, refresh x1; the row follows the rerendered props, not the dead overlay', async () => {
    dismiss.mockRejectedValue(new Error('socket hang up'))
    const { rerender } = render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await screen.findByText(MSG_REJ)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sup-inbox:dismiss')
    await waitFor(() => expect(rowOf('Title a')).not.toBeNull())    // overlay removed -> server props (row still there)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(ui([B]))                               // the write HAD landed: the refresh brings props without it
    expect(rowOf('Title a')).toBeNull()
  })

  it('rejects with the server unreachable: message + connection toast stay, no refresh (a failed refresh would hard-reload), row follows the props', async () => {
    ping.setReachable(false)
    dismiss.mockRejectedValue(new Error('socket hang up'))
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await screen.findByText(MSG_REJ)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await waitFor(() => expect(rowOf('Title a')).not.toBeNull())
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG_REJ)).toBeTruthy()
  })

  it('a new click clears the previous message', async () => {
    dismiss.mockResolvedValueOnce({ error: 'x' }).mockResolvedValueOnce({ ok: true })
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await screen.findByText(MSG_ERR)
    await waitFor(() => expect(rowOf('Title a')).not.toBeNull())   // settled: the second click targets row a again
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    expect(screen.queryByText(MSG_ERR)).toBeNull()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('rejection of the LAST row: the message is still visible when the refreshed list is empty', async () => {
    dismiss.mockRejectedValue(new Error('x'))
    const { rerender } = render(ui([A]))
    fireEvent.click(screen.getByTitle('Dismiss'))
    await screen.findByText(MSG_REJ)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(rowOf('Title a')).not.toBeNull())   // settled before the refreshed (empty) props arrive
    rerender(ui([]))
    expect(screen.getByText('No notifications.')).toBeTruthy()
    expect(screen.getByText(MSG_REJ)).toBeTruthy()
  })
})

describe('InboxList.onDismiss — tells the header bell', () => {
  it('ok: emit x1', async () => {
    dismiss.mockResolvedValue({ ok: true })
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('returned { error }: emit x1 (the write may have landed)', async () => {
    dismiss.mockResolvedValue({ error: 'RLS said no' })
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await screen.findByText(MSG_ERR)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('rejects: emit x1', async () => {
    dismiss.mockRejectedValue(new Error('socket hang up'))
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await screen.findByText(MSG_REJ)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(emit).toHaveBeenCalledTimes(1)
  })
})

describe('InboxList.onMarkRead (check button) — optimistic overlay, one repaint', () => {
  it('ok: unread control disappears at once, refresh x1; read styling follows the rerendered props', async () => {
    const d = deferred<{ ok: true }>()
    markRead.mockReturnValue(d.promise)
    const { rerender } = render(ui([A]))
    expect(screen.queryByTitle('Mark read')).not.toBeNull()
    fireEvent.click(screen.getByTitle('Mark read'))
    expect(markRead).toHaveBeenCalledWith('a')
    expect(screen.queryByTitle('Mark read')).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    d.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    rerender(ui([{ ...A, read_at: '2026-10-06T00:00:01Z' }]))
    expect(screen.queryByTitle('Mark read')).toBeNull()
    expect(screen.getByText('Title a').closest('li')?.className).toContain('opacity-60')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error }: unread state comes back, message, refresh x1', async () => {
    markRead.mockResolvedValue({ error: 'nope' })
    render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await screen.findByText(MSG_ERR)
    await waitFor(() => expect(screen.queryByTitle('Mark read')).not.toBeNull())   // overlay removal lands after the message
    expect(screen.getByText('Title a').closest('li')?.className).not.toContain('opacity-60')   // negative: after the positive wait
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a new mark-read click clears the previous message', async () => {
    dismiss.mockResolvedValue({ error: 'x' })
    markRead.mockResolvedValue({ ok: true })
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await screen.findByText(MSG_ERR)
    await waitFor(() => expect(rowOf('Title a')).not.toBeNull())   // settled: the mark-read click targets row a again
    fireEvent.click(screen.getAllByTitle('Mark read')[0])
    expect(screen.queryByText(MSG_ERR)).toBeNull()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('rejects: PR B message, breadcrumb, refresh x1; unread follows the props (overlay gone)', async () => {
    markRead.mockRejectedValue(new Error('socket hang up'))
    const { rerender } = render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await screen.findByText(MSG_REJ)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sup-inbox:read')
    await waitFor(() => expect(screen.queryByTitle('Mark read')).not.toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(ui([{ ...A, read_at: '2026-10-06T00:00:01Z' }]))   // it had landed
    expect(screen.queryByTitle('Mark read')).toBeNull()
  })
})

describe('InboxList.onMarkRead (check button) — tells the header bell', () => {
  it('ok: emit x1', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('returned { error }: emit x1 (the write may have landed)', async () => {
    markRead.mockResolvedValue({ error: 'nope' })
    render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await screen.findByText(MSG_ERR)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('rejects: emit x1', async () => {
    markRead.mockRejectedValue(new Error('socket hang up'))
    render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await screen.findByText(MSG_REJ)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(emit).toHaveBeenCalledTimes(1)
  })
})

describe('InboxList overlay entries are per click', () => {
  it('a read that settles while a dismiss on the same row is still in flight does not bring the row back', async () => {
    const r = deferred<{ ok: true }>()
    const d = deferred<{ ok: true }>()
    markRead.mockReturnValue(r.promise)
    dismiss.mockReturnValue(d.promise)
    const { rerender } = render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    fireEvent.click(screen.getByTitle('Dismiss'))
    expect(rowOf('Title a')).toBeNull()
    r.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()                                   // the read's transition (overlay removal) has committed
    rerender(ui([{ ...A, read_at: '2026-10-06T00:00:01Z' }]))
    expect(rowOf('Title a')).toBeNull()             // the dismiss overlay survives the read's settle
    d.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    await flush()
    rerender(ui([]))
    expect(screen.getByText('No notifications.')).toBeTruthy()
  })
})

describe('InboxList overlay retires on fresh rows from ANY refresh', () => {
  it('a read whose probe failed is retired by fresh rows after ANOTHER action cancelled its retry: the row follows the server (unread)', async () => {
    ping.setReachable(false)
    markRead.mockResolvedValue({ ok: true })
    const { rerender } = render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Mark read')[0])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getAllByTitle('Mark read')).toHaveLength(1)        // a's overlay: read
    ping.setReachable(true)
    dismiss.mockResolvedValue({ ok: true })
    fireEvent.click(screen.getAllByTitle('Dismiss')[1])              // another action: its noteServerReached() cancels a's armed retry
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    rerender(ui([A]))                                                // fresh rows: the server still says a is unread
    await waitFor(() => expect(screen.queryByTitle('Mark read')).not.toBeNull())
  })
})

// The inbox follows the header bell (and other tabs): an event from elsewhere repaints once; the inbox's own
// click must not double-refresh (rule S: exactly one refresh per click).
describe('InboxList follows changes announced elsewhere', () => {
  it('an event from elsewhere: refresh x1', async () => {
    render(ui([A]))
    expect(refresh).not.toHaveBeenCalled()
    await elsewhere()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('its own mark-read click: refresh x1 in total, not 2 (the inbox skips its own announcement)', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('its own dismiss click: refresh x1 in total', async () => {
    dismiss.mockResolvedValue({ ok: true })
    render(ui([A, B]))
    fireEvent.click(screen.getAllByTitle('Dismiss')[0])
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // The navigating counter is only raised by a <Link> click that LEAVES the page. A click that stays (the check button, a
  // ctrl/new-tab click on a linked row) must leave it at zero for good: a leaked increment would mute the bell for the
  // rest of the session, and the existing in-flight test cannot see that because it never waits for the settle.
  it('a non-navigating click (check button) leaves the counter at zero: after it settles, an event from elsewhere refreshes', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))        // its own settle
    await flush()
    await elsewhere()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('a non-navigating click (ctrl-click on a linked row) leaves the counter at zero: after it settles, an event from elsewhere refreshes', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'), { ctrlKey: true })
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    await elsewhere()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('an event from elsewhere while its own click is in flight still repaints (only its own announcement is skipped)', async () => {
    const d = deferred<{ ok: true }>()
    markRead.mockReturnValue(d.promise)
    render(ui([A]))
    fireEvent.click(screen.getByTitle('Mark read'))
    await elsewhere()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    d.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('mid-navigation (a plain <Link> click is leaving the page): an event does not refresh', async () => {
    const d = deferred<{ ok: true }>()
    markRead.mockReturnValue(d.promise)
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'))
    await elsewhere()
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    d.resolve({ ok: true })
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('once a navigating click has settled (e.g. the navigation was cancelled) the inbox follows events again', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'))
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    await elsewhere()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('two overlapping navigating clicks: the first settling does not reopen the gate while the second is in flight', async () => {
    const L2 = mk('m', { kind: 'dar.submitted', detachment_id: 'det-2', payload: { work_date: '2026-10-05' } })
    const d1 = deferred<{ ok: true }>(); const d2 = deferred<{ ok: true }>()
    markRead.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)
    render(ui([LINKED, L2]))
    fireEvent.click(screen.getByText('Title l'))
    fireEvent.click(screen.getByText('Title m'))
    d1.resolve({ ok: true })
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await flush()
    await elsewhere()                       // first click settled, second still pending: still leaving the page
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    d2.resolve({ ok: true })
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(2))
    await flush()
    await elsewhere()                       // both settled: the inbox follows the bell again
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('unmount removes the listener', async () => {
    const removed = vi.spyOn(window, 'removeEventListener')
    const { unmount } = render(ui([A]))
    unmount()
    expect(removed.mock.calls.map((c) => c[0])).toContain('ew:supervisor-notifications-change')
    removed.mockRestore()
    await elsewhere()
    await flush()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// E3: a hidden tab does not re-render the inbox for every bell event; it catches up ONCE when it is looked at again.
function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}
describe('InboxList in a hidden tab', () => {
  afterEach(() => { delete (document as unknown as Record<string, unknown>).visibilityState })

  it('an event while hidden: no refresh', async () => {
    render(ui([A]))
    await act(async () => { setVisibility('hidden') })
    await elsewhere()
    await flush()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('becoming visible after a miss: exactly one refresh', async () => {
    render(ui([A]))
    await act(async () => { setVisibility('hidden') })
    await elsewhere()
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { setVisibility('visible') })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('becoming visible with no miss: no refresh', async () => {
    render(ui([A]))
    await act(async () => { setVisibility('hidden') })
    await act(async () => { setVisibility('visible') })
    await flush()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('several events while hidden: still one refresh, and the miss is cleared (a second visible does nothing)', async () => {
    render(ui([A]))
    await act(async () => { setVisibility('hidden') })
    await elsewhere(); await elsewhere(); await elsewhere()
    await flush()
    await act(async () => { setVisibility('visible') })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { setVisibility('hidden'); setVisibility('visible') })
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a visible-tab event still refreshes at once (the hidden rule is not a global mute)', async () => {
    render(ui([A]))
    await elsewhere()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('an event the inbox skips (a navigating click, its own announcement) never becomes a miss', async () => {
    const d = deferred<{ ok: true }>()
    markRead.mockReturnValue(d.promise)
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'))   // navigating click: events are skipped
    await act(async () => { setVisibility('hidden') })
    await elsewhere()
    await flush()
    d.resolve({ ok: true })
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1)) // its own announcement, still hidden
    await flush()
    await act(async () => { setVisibility('visible') })
    await flush()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('becoming visible while a navigating click is in flight: no refresh, the miss is kept and caught up once after it settles', async () => {
    const d = deferred<{ ok: true }>()
    markRead.mockReturnValue(d.promise)
    render(ui([LINKED]))
    await act(async () => { setVisibility('hidden') })
    await elsewhere()                                   // recorded as a miss
    await flush()
    fireEvent.click(screen.getByText('Title l'))  // a push is now in flight
    await act(async () => { setVisibility('visible') })
    await flush()
    expect(refresh).not.toHaveBeenCalled()        // a refresh now would re-render the destination twice
    d.resolve({ ok: true })
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { setVisibility('hidden'); setVisibility('visible') })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('unmount with a miss pending removes the visibility listener (no refresh from beyond the grave)', async () => {
    const removed = vi.spyOn(document, 'removeEventListener')
    const { unmount } = render(ui([A]))
    await act(async () => { setVisibility('hidden') })
    await elsewhere()
    await flush()
    unmount()
    expect(removed.mock.calls.map((c) => c[0])).toContain('visibilitychange')
    removed.mockRestore()
    await act(async () => { setVisibility('visible') })
    await flush()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('InboxList rows are never seeded once from props', () => {
  it('rerendering with a different server list shows that list', () => {
    const { rerender } = render(ui([A]))
    rerender(ui([A, B]))
    expect(rowOf('Title b')).not.toBeNull()
    rerender(ui([B]))
    expect(rowOf('Title a')).toBeNull()
  })
})

describe('InboxList <Link> click — marks read while navigating, never refreshes the destination', () => {
  it('plain click: action called, row reads as read, refresh x0', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'))
    expect(markRead).toHaveBeenCalledWith('l')
    expect(screen.queryByTitle('Mark read')).toBeNull()
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1))
    await Promise.resolve()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('plain click, action rejects: no unhandled rejection, breadcrumb, no message, refresh x0', async () => {
    markRead.mockRejectedValue(new Error('deploy'))
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'))
    await waitFor(() => expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sup-inbox:read'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('already-read linked row: click does not call the action and does not tell the bell', async () => {
    render(ui([{ ...LINKED, read_at: '2026-10-06T00:00:01Z' }]))
    fireEvent.click(screen.getByText('Title l'))
    await flush()
    expect(markRead).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })

  // The header bell stays mounted while the supervisor navigates, so a navigating click must still tell it.
  it('plain click (navigating): emit x1, refresh x0', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'))
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('plain click (navigating), action rejects: emit x1, refresh x0', async () => {
    markRead.mockRejectedValue(new Error('deploy'))
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'))
    await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
    await flush()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sup-inbox:read')
    expect(refresh).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledTimes(1)
  })


  it('ctrl-click (opens a new tab, the inbox STAYS): full settle, refresh x1', async () => {
    markRead.mockResolvedValue({ ok: true })
    render(ui([LINKED]))
    fireEvent.click(screen.getByText('Title l'), { ctrlKey: true })
    expect(markRead).toHaveBeenCalledWith('l')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(emit).toHaveBeenCalledTimes(1)
  })
})
