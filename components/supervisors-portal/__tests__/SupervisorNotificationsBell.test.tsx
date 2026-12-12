import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// The bell must (1) read only the viewer's own notifications — RLS shows an
// admin every supervisor's rows, so without the recipient filter a tap in the
// preview marks someone else's notification read — and (2) never leave an
// optimistic "read" state behind when the write fails or the action rejects.
// The unread number is the portal's shared one, so the bell renders inside the
// real UnreadNotificationsProvider: a private count poll in the bell would
// show up here as an extra read.

const mocks = vi.hoisted(() => ({
  eqCalls: [] as { table: string; args: unknown[] }[],
  fromCalls: [] as { table: string; head: boolean; is: unknown[][] }[],
  readAt: null as string | null,
  // Count polls reject (offline) while set.
  countOffline: false,
  rowOverride: {} as Record<string, unknown>,
  // null = 1 unread unless readAt; a number overrides the head-count query only.
  count: null as number | null,
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  toastError: vi.fn(),
  // Queued list reads: each preview-list read takes the next one (a test controls when/how it settles).
  listQueue: [] as Array<() => Promise<unknown>>,
}))

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('@/app/dashboard/supervisors-portal/notifications/actions', () => ({
  markNotificationRead: mocks.markNotificationRead,
  markAllNotificationsRead: mocks.markAllNotificationsRead,
}))

function makeClient() {
  return {
    from: (table: string) => {
      const call = { table, head: false, is: [] as unknown[][] }
      mocks.fromCalls.push(call)
      const q: Record<string, unknown> = {}
      q.select = (_cols: string, opts?: { head?: boolean }) => { call.head = !!opts?.head; return q }
      for (const m of ['order', 'limit']) q[m] = () => q
      q.is = (...args: unknown[]) => { call.is.push(args); return q }
      q.eq = (...args: unknown[]) => { mocks.eqCalls.push({ table, args }); return q }
      q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      if (table === 'supervisor_notifications' && !call.head) {
        const next = mocks.listQueue.shift()
        if (next) return next().then(resolve, reject)
      }
      return (call.head && mocks.countOffline) ? reject(new Error('offline')) : resolve(
        table === 'notification_registry'
          ? { data: [], error: null }
          : {
              count: mocks.count ?? (mocks.readAt ? 0 : 1),
              data: [{
                id: 'n-1', kind: 'x', priority: 'high', title: 'Post uncovered', body: null,
                payload: null, read_at: mocks.readAt, detachment_id: null,
                created_at: '2026-10-06T00:00:00Z', detachments: null, ...mocks.rowOverride,
              }],
              error: null,
            },
      )
      }
      return q
    },
  }
}
vi.mock('next/link', () => ({
  default: ({ href, onClick, children, className }: { href: string; onClick?: (e: React.MouseEvent) => void; children: React.ReactNode; className?: string }) => (
    <a href={href} className={className} onClick={(e) => { onClick?.(e); e.preventDefault() }}>{children}</a>
  ),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => makeClient() }))

import { SupervisorNotificationsBell } from '../SupervisorNotificationsBell'
import { UnreadNotificationsProvider } from '@/components/notifications/UnreadNotificationsProvider'
// The REAL events module: the bell and the inbox share it, so the test drives it the way the inbox does.
import { emitSupervisorBellChange, subscribeSupervisorBellChange } from '@/lib/notifications/supervisor-bell-events'

const notificationReads = () => mocks.fromCalls.filter((c) => c.table === 'supervisor_notifications').length
// The count poll is a head-only select; the preview list is a real one.
const countReads = () => mocks.fromCalls.filter((c) => c.table === 'supervisor_notifications' && c.head).length
const listReads = () => notificationReads() - countReads()

function renderBell() {
  return render(
    <UnreadNotificationsProvider userId="viewer-1">
      <SupervisorNotificationsBell userId="viewer-1" />
    </UnreadNotificationsProvider>,
  )
}

async function openPreview() {
  renderBell()
  // Initial unread count resolves → badge shows 1.
  await screen.findByRole('button', { name: 'Notifications (1 unread)' })
  fireEvent.click(screen.getByRole('button', { name: 'Notifications (1 unread)' }))
  return screen.findByRole('button', { name: /Post uncovered/ })
}

beforeEach(() => {
  mocks.eqCalls.length = 0
  mocks.fromCalls.length = 0
  mocks.readAt = null
  mocks.countOffline = false
  mocks.count = null
  mocks.rowOverride = {}
  mocks.markNotificationRead.mockReset()
  mocks.markAllNotificationsRead.mockReset()
  mocks.toastError.mockReset()
  mocks.listQueue.length = 0
})

describe('SupervisorNotificationsBell', () => {
  it('filters both the unread count and the preview list to the viewer', async () => {
    await openPreview()
    const recipientFilters = mocks.eqCalls.filter(
      (c) => c.table === 'supervisor_notifications' && c.args[0] === 'recipient_user_id' && c.args[1] === 'viewer-1',
    )
    // One for the (shared) count poll, one for the preview list — the bell
    // adds no count poll of its own.
    expect(recipientFilters).toHaveLength(2)
    expect(countReads()).toBe(1)
    expect(listReads()).toBe(1)
    // A dismissed notification is gone from the inbox, so not in the preview.
    const list = mocks.fromCalls.find((c) => c.table === 'supervisor_notifications' && !c.head)
    expect(list?.is).toEqual([['dismissed_at', null]])
  })

  // Codex P2 (#1321 adversarial): offline, "Mark all read" rejects AND the
  // re-read fails. The shared count used to stay at 0 — every tab badge, the
  // home Inbox card and the PWA app badge with it.
  it('puts the shared count back when mark-all fails offline and the re-read fails too', async () => {
    mocks.markAllNotificationsRead.mockRejectedValue(new TypeError('Failed to fetch'))
    await openPreview()
    mocks.countOffline = true
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    expect(await screen.findByRole('button', { name: 'Notifications (1 unread)' })).toBeTruthy()
  })

  it('does the same for a single mark-read', async () => {
    mocks.markNotificationRead.mockRejectedValue(new TypeError('Failed to fetch'))
    const row = await openPreview()
    mocks.countOffline = true
    await act(async () => { fireEvent.click(row) })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    expect(await screen.findByRole('button', { name: 'Notifications (1 unread)' })).toBeTruthy()
  })

  it('keeps 0 after a successful mark-all even when the confirming poll fails', async () => {
    mocks.markAllNotificationsRead.mockResolvedValue({ ok: true })
    await openPreview()
    mocks.countOffline = true
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    await waitFor(() => expect(mocks.markAllNotificationsRead).toHaveBeenCalledWith({ revalidate: false }))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeTruthy()
  })

  it('reloads from the database and tells the user when mark-read fails', async () => {
    mocks.markNotificationRead.mockResolvedValue({ error: 'boom' })
    const row = await openPreview()
    const readsBefore = notificationReads()
    await act(async () => { fireEvent.click(row) })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't mark it read: boom"))
    // List AND count re-read, so the still-unread row shows unread again.
    await waitFor(() => expect(notificationReads()).toBe(readsBefore + 2))
    expect(await screen.findByRole('button', { name: 'Notifications (1 unread)' })).toBeTruthy()
  })

  it('handles a rejected action (stale deploy / offline) the same way', async () => {
    mocks.markAllNotificationsRead.mockRejectedValue(new Error('Failed to find Server Action'))
    await openPreview()
    const readsBefore = notificationReads()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(
      "Couldn't mark all read — check your connection and try again.",
    ))
    await waitFor(() => expect(notificationReads()).toBe(readsBefore + 2))
  })

  it('does not reload the list or warn when the write succeeds', async () => {
    mocks.markNotificationRead.mockResolvedValue({ ok: true })
    const row = await openPreview()
    const listBefore = listReads()
    await act(async () => { fireEvent.click(row) })
    await waitFor(() => expect(mocks.markNotificationRead).toHaveBeenCalledWith('n-1'))
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(listReads()).toBe(listBefore)
  })

  it('shows the optimistic decrement straight away on the shared count', async () => {
    let finish!: (v: unknown) => void
    mocks.markNotificationRead.mockReturnValue(new Promise((r) => { finish = r }))
    const row = await openPreview()
    await act(async () => { fireEvent.click(row) })
    // The write is still in flight: the badge already dropped to 0.
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeTruthy()
    mocks.readAt = new Date().toISOString() // the refresh that follows will read 0
    await act(async () => { finish({ ok: true }) })
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeTruthy()
  })

  // The count is shared with the tab-strip / bottom-bar badges; after every
  // write the bell re-reads it so none of them keeps saying 41 next to a bell
  // that says 0. (Optimistic adjust alone would drift if the write half-failed.)
  it('re-reads the shared count after mark-read and mark-all, success or failure', async () => {
    mocks.markNotificationRead.mockResolvedValue({ ok: true })
    mocks.markAllNotificationsRead.mockResolvedValue({ error: 'boom' })
    await openPreview()
    const before = countReads()
    // Mark-all first: it fails, so the resync brings the row back unread and
    // the single mark-read below has something to act on.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    await waitFor(() => expect(countReads()).toBe(before + 1))
    await screen.findByRole('button', { name: 'Notifications (1 unread)' })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Post uncovered/ })) })
    await waitFor(() => expect(countReads()).toBe(before + 2))
  })

  it('opens with focus on the panel, not on Mark all read (a stray Enter would clear the inbox)', async () => {
    await openPreview()
    const panel = screen.getByRole('dialog', { name: 'Notifications preview' })
    await waitFor(() => expect(document.activeElement).toBe(panel))
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Mark all read' }))
  })
})

// A message from ANOTHER tab (the inbox open there, or its bell) arrives on the BroadcastChannel. A second channel
// instance in this process stands in for that tab: a channel never delivers to the instance that posted.
const fromOtherTab = () => {
  const other = new BroadcastChannel('ew-supervisor-notifications')
  other.postMessage('change')
  other.close()
}

// The inbox page (or another tab) marks something read: the badge must follow now, not at the next 60s poll.
describe('SupervisorNotificationsBell follows the inbox', () => {
  it('re-reads the shared count when ANOTHER tab reports a change', async () => {
    mocks.count = 3
    renderBell()
    await screen.findByRole('button', { name: 'Notifications (3 unread)' })
    const before = countReads()
    mocks.count = 2
    await act(async () => { fromOtherTab() })
    expect(await screen.findByRole('button', { name: 'Notifications (2 unread)' })).toBeTruthy()
    expect(countReads()).toBe(before + 1)
  })

  // The inbox in THIS tab calls the provider's refresh itself after its own write, so the bell re-reading on the
  // same-tab event would be a second poll for one click.
  it('does not poll the count again for a change made in this tab (its writer already did)', async () => {
    mocks.count = 3
    renderBell()
    await screen.findByRole('button', { name: 'Notifications (3 unread)' })
    const before = countReads()
    await act(async () => { emitSupervisorBellChange() })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(countReads()).toBe(before)
  })

  it('a count read that rejects after another tab reports a change is swallowed; the badge keeps its value', async () => {
    mocks.count = 3
    renderBell()
    await screen.findByRole('button', { name: 'Notifications (3 unread)' })
    const before = countReads()
    mocks.countOffline = true
    await act(async () => { fromOtherTab() })
    await waitFor(() => expect(countReads()).toBe(before + 1)) // the failing read really ran
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(screen.getByRole('button', { name: 'Notifications (3 unread)' })).toBeTruthy()
  })

  // An OPEN preview would otherwise keep showing rows the inbox just read or dismissed.
  it('an event reloads the preview list while the popover is open', async () => {
    const row = await openPreview()
    expect(row).toBeTruthy()
    expect(listReads()).toBe(1)
    await act(async () => { emitSupervisorBellChange() })
    await waitFor(() => expect(listReads()).toBe(2))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(listReads()).toBe(2)
  })

  it('an event does not load the preview while the popover is closed', async () => {
    mocks.count = 3
    renderBell()
    await screen.findByRole('button', { name: 'Notifications (3 unread)' })
    await act(async () => { emitSupervisorBellChange() })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(listReads()).toBe(0)
  })

  it('an event does not reload the preview after the popover is closed again', async () => {
    const row = await openPreview()
    expect(row).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Notifications (1 unread)' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => { emitSupervisorBellChange() })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(listReads()).toBe(1)
  })

  it('stops listening once unmounted', async () => {
    mocks.count = 3
    const { unmount } = renderBell()
    await screen.findByRole('button', { name: 'Notifications (3 unread)' })
    const removed = vi.spyOn(window, 'removeEventListener')
    unmount()
    // The listener is really detached, not just neutralised by an effect's cancelled flag.
    expect(removed.mock.calls.map((c) => c[0])).toContain('ew:supervisor-notifications-change')
    removed.mockRestore()
    const readsBefore = notificationReads()
    await act(async () => { emitSupervisorBellChange(); fromOtherTab() })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(notificationReads()).toBe(readsBefore)
  })
})

// The bell's own writes must reach the inbox page in another tab and any other listener, without the bell
// re-reading what it just wrote (its own count is already right, and a failed write resyncs by itself).
describe('SupervisorNotificationsBell tells the others', () => {
  it('emits once after mark-one settles ok', async () => {
    const seen = vi.fn()
    const off = subscribeSupervisorBellChange(seen)
    mocks.markNotificationRead.mockResolvedValue({ ok: true })
    const row = await openPreview()
    await act(async () => { fireEvent.click(row) })
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
    off()
  })

  // A failed or rejected write may still have landed, so the others re-read in those cases too.
  it('emits once after mark-one returns an error', async () => {
    const seen = vi.fn()
    const off = subscribeSupervisorBellChange(seen)
    mocks.markNotificationRead.mockResolvedValue({ error: 'boom' })
    const row = await openPreview()
    await act(async () => { fireEvent.click(row) })
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
    off()
  })

  it('emits once after mark-one rejects', async () => {
    const seen = vi.fn()
    const off = subscribeSupervisorBellChange(seen)
    mocks.markNotificationRead.mockRejectedValue(new Error('deploy'))
    const row = await openPreview()
    await act(async () => { fireEvent.click(row) })
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
    off()
  })

  it('emits once after mark-all settles', async () => {
    const seen = vi.fn()
    const off = subscribeSupervisorBellChange(seen)
    mocks.markAllNotificationsRead.mockResolvedValue({ ok: true })
    await openPreview()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
    off()
  })

  // One click = one count poll (the op's commit) and no list reload: the emit must not add a second poll
  // or reload the bell's own preview.
  it('does not re-read its own count or list because of its own emit', async () => {
    mocks.markNotificationRead.mockResolvedValue({ ok: true })
    const row = await openPreview()
    const countBefore = countReads()
    const listBefore = listReads()
    const seen = vi.fn()
    const off = subscribeSupervisorBellChange(seen) // another listener in this tab still hears it
    await act(async () => { fireEvent.click(row) })
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(countReads()).toBe(countBefore + 1)
    expect(listReads()).toBe(listBefore)
    off()
  })
})

const LINKED_ROW = { kind: 'dar.submitted', detachment_id: 'det-1', payload: { work_date: '2026-10-05' } }
async function openLinkedPreview() {
  mocks.rowOverride = LINKED_ROW
  renderBell()
  await screen.findByRole('button', { name: 'Notifications (1 unread)' })
  fireEvent.click(screen.getByRole('button', { name: 'Notifications (1 unread)' }))
  return screen.findByRole('link', { name: /Post uncovered/ })
}

describe('SupervisorNotificationsBell link click announces whether it is leaving the page', () => {
  it('a plain click on a preview row: navigating:true', async () => {
    mocks.markNotificationRead.mockResolvedValue({ ok: true })
    const seen = vi.fn(); const off = subscribeSupervisorBellChange(seen)
    fireEvent.click(await openLinkedPreview())
    await waitFor(() => expect(seen).toHaveBeenCalledWith({ remote: false, navigating: true }))
    off()
  })
  it('a ctrl-click (opens a new tab, this page stays): navigating:false', async () => {
    mocks.markNotificationRead.mockResolvedValue({ ok: true })
    const seen = vi.fn(); const off = subscribeSupervisorBellChange(seen)
    fireEvent.click(await openLinkedPreview(), { ctrlKey: true })
    await waitFor(() => expect(seen).toHaveBeenCalledWith({ remote: false, navigating: false }))
    off()
  })
  it('a row with no link (a button, nothing to navigate to): navigating:false', async () => {
    mocks.markNotificationRead.mockResolvedValue({ ok: true })
    const seen = vi.fn(); const off = subscribeSupervisorBellChange(seen)
    fireEvent.click(await openPreview())
    await waitFor(() => expect(seen).toHaveBeenCalledWith({ remote: false, navigating: false }))
    off()
  })
  it('mark-all never claims to be navigating', async () => {
    mocks.markAllNotificationsRead.mockResolvedValue({ ok: true })
    const seen = vi.fn(); const off = subscribeSupervisorBellChange(seen)
    await openPreview()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    await waitFor(() => expect(seen).toHaveBeenCalledWith({ remote: false, navigating: false }))
    off()
  })
})

const LOAD_ERROR = "Couldn't load notifications. Open the inbox instead."
const listOf = (title: string) => ({ data: [{ id: `n-${title}`, kind: 'x', priority: 'high', title, body: null, payload: null, read_at: null, detachment_id: null, created_at: '2026-10-06T00:00:00Z', detachments: null }], error: null })
function gate() { let resolve!: (v: unknown) => void; const p = new Promise((r) => { resolve = r }); return { run: () => p, resolve } }
const flushMicro = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

describe('SupervisorNotificationsBell.loadPreview — ordering, unmount, failure', () => {
  it('out-of-order resolution keeps the NEWER list', async () => {
    await openPreview()
    const a = gate(); const b = gate()
    mocks.listQueue.push(a.run, b.run)
    await act(async () => { emitSupervisorBellChange() })      // load A (older)
    await act(async () => { emitSupervisorBellChange() })      // load B (newer)
    await act(async () => { b.resolve(listOf('Newer')) })
    await screen.findByText('Newer')
    await act(async () => { a.resolve(listOf('Older')) })
    await flushMicro()
    expect(screen.queryByText('Older')).toBeNull()
    expect(screen.getByText('Newer')).toBeTruthy()
  })

  // A SUPERSEDED read that fails must stay silent: only the newest call may write, and showing the error for an
  // older read would put a "couldn't load" banner over the newer list that loaded fine.
  it('an OLDER load that REJECTS after a newer one succeeded shows no load error and keeps the newer list', async () => {
    await openPreview()
    const a = gate(); const b = gate()
    mocks.listQueue.push(a.run, b.run)
    await act(async () => { emitSupervisorBellChange() })      // load A (older)
    await act(async () => { emitSupervisorBellChange() })      // load B (newer)
    await act(async () => { b.resolve(listOf('Newer')) })
    await screen.findByText('Newer')
    await act(async () => { a.resolve(Promise.reject(new Error('net down'))) })
    await flushMicro()
    expect(screen.queryByText(LOAD_ERROR)).toBeNull()
    expect(screen.getByText('Newer')).toBeTruthy()
  })

  it('an OLDER load that resolves with { error } after a newer one succeeded shows no load error and keeps the newer list', async () => {
    await openPreview()
    const a = gate(); const b = gate()
    mocks.listQueue.push(a.run, b.run)
    await act(async () => { emitSupervisorBellChange() })
    await act(async () => { emitSupervisorBellChange() })
    await act(async () => { b.resolve(listOf('Newer')) })
    await screen.findByText('Newer')
    await act(async () => { a.resolve({ data: null, error: { message: 'permission denied' } }) })
    await flushMicro()
    expect(screen.queryByText(LOAD_ERROR)).toBeNull()
    expect(screen.getByText('Newer')).toBeTruthy()
  })

  it('the NEWEST load failing still shows the error (the guards are about superseded reads only)', async () => {
    await openPreview()
    const a = gate(); const b = gate()
    mocks.listQueue.push(a.run, b.run)
    await act(async () => { emitSupervisorBellChange() })
    await act(async () => { emitSupervisorBellChange() })
    await act(async () => { a.resolve(listOf('Older')) })
    await act(async () => { b.resolve({ data: null, error: { message: 'permission denied' } }) })
    expect(await screen.findByText(LOAD_ERROR)).toBeTruthy()
    expect(screen.queryByText('Older')).toBeNull()
  })

  // Smoke only: React 19 no longer warns on set-state-after-unmount, so this cannot be mutation-proven.
  it('unmounting mid-load throws nothing and logs nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await openPreview()
    const a = gate(); mocks.listQueue.push(a.run)
    await act(async () => { emitSupervisorBellChange() })
    cleanup()
    await act(async () => { a.resolve(listOf('Late')) })
    await flushMicro()
    expect(err).not.toHaveBeenCalled()
    expect(screen.queryByText('Late')).toBeNull()
    err.mockRestore()
  })

  it('a load that THROWS shows the load error — event path', async () => {
    await openPreview()
    mocks.listQueue.push(() => Promise.reject(new Error('net down')))
    await act(async () => { emitSupervisorBellChange() })
    expect(await screen.findByText(LOAD_ERROR)).toBeTruthy()
  })

  it('a load that THROWS shows the load error — open path', async () => {
    mocks.count = 3
    renderBell()
    await screen.findByRole('button', { name: 'Notifications (3 unread)' })
    mocks.listQueue.push(() => Promise.reject(new Error('net down')))
    fireEvent.click(screen.getByRole('button', { name: 'Notifications (3 unread)' }))
    expect(await screen.findByText(LOAD_ERROR)).toBeTruthy()
  })

  it('a load that THROWS shows the load error — resync-after-failure path', async () => {
    mocks.markNotificationRead.mockRejectedValue(new Error('deploy'))
    const row = await openPreview()
    mocks.listQueue.push(() => Promise.reject(new Error('net down')))
    await act(async () => { fireEvent.click(row) })
    expect(await screen.findByText(LOAD_ERROR)).toBeTruthy()
  })

  it('a later successful load clears the error', async () => {
    await openPreview()
    mocks.listQueue.push(() => Promise.reject(new Error('net down')))
    await act(async () => { emitSupervisorBellChange() })
    await screen.findByText(LOAD_ERROR)
    await act(async () => { emitSupervisorBellChange() })
    await screen.findByRole('button', { name: /Post uncovered/ })
    expect(screen.queryByText(LOAD_ERROR)).toBeNull()
  })
})
