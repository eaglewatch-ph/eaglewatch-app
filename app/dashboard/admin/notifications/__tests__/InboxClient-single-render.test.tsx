// One render per click: the inbox actions revalidatePath by default (the bell's
// non-refreshing taps rely on it), so InboxClient — which router.refresh()es on
// success — must opt out with { revalidate: false } on markReadUnified.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import InboxClient, { type InboxRow } from '../InboxClient'

const { refresh, markReadUnified, markUnreadUnified, unacknowledgeNotification, acknowledgeNotifications, toastError, toastDismiss } = vi.hoisted(() => ({
  toastError: vi.fn(), toastDismiss: vi.fn(),
  refresh: vi.fn(), markReadUnified: vi.fn(), markUnreadUnified: vi.fn(),
  unacknowledgeNotification: vi.fn(), acknowledgeNotifications: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/notifications',
}))
vi.mock('@/lib/notifications/unified-read-actions', () => ({ markReadUnified, markUnreadUnified }))
vi.mock('@/lib/notifications/inbox-read-actions', () => ({ unacknowledgeNotification }))
vi.mock('../actions', () => ({ acknowledgeNotifications }))
// error / dismiss: the recovery path (useSafeRefresh, noteServerReached) dismisses and raises the connection toast.
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: toastError, dismiss: toastDismiss }) }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/notifications/NotificationFactsStrip', () => ({ NotificationFactsStrip: () => null }))
vi.mock('@/components/notifications/ExpandableBody', () => ({ ExpandableBody: () => null }))
vi.mock('@/components/notifications/DigestBody', () => ({ DigestBody: () => null }))
// Swipe row stub: a button that fires the row's onAction (the swipe "Mark read").
vi.mock('@/components/admin/queue-page/SwipeActionsRow', () => ({
  SwipeRowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SwipeActionsRow: ({ children, onAction }: { children: React.ReactNode; onAction: () => void }) => (
    <div>{children}<button type="button" onClick={onAction}>swipe-mark-read</button></div>
  ),
}))

const row: InboxRow = {
  id: 'n1', source: 'admin', type: 't', label: 'L', severity: 'medium', topic: 'x', title: 'Row title',
  body: 'b', payload: null, created_at: '2026-10-01T00:00:00Z', detachment_id: null, resource_type: null,
  resource_id: null, status: 'unread', pending: true, action_required: true, read_by_me: false,
  archived: false, acknowledged_at: null, acknowledged_by_name: null, href: null, actions: [],
}

function mount() {
  return render(<InboxClient rows={[row]} tab="all" page={1} perPage={25} total={1} prevHref={null} nextHref={null} />)
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing()
  markReadUnified.mockResolvedValue({ ok: true })
  markUnreadUnified.mockResolvedValue({ ok: true })
  acknowledgeNotifications.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('InboxClient single render per click', () => {
  it('bulk Mark read passes revalidate:false and refreshes once', async () => {
    mount()
    fireEvent.click(screen.getByLabelText('Select notification: Row title'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark read' })[0])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(markReadUnified).toHaveBeenCalledWith([{ source: 'admin', id: 'n1' }], { revalidate: false })
  })

  // The selection bar exists only while rows are selected: emptying the selection before the probe would unmount it (buttons, error line, toast Retry
  // context) the moment the server cannot be reached. The submitted rows leave the selection only when the refresh is issued.
  it('bulk Mark read with the server unreachable keeps the selection bar; it clears once the refresh is issued', async () => {
    ping.setReachable(false)
    mount()
    fireEvent.click(screen.getByLabelText('Select notification: Row title'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark read' })[0])
    await waitFor(() => expect(markReadUnified).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getAllByText('1 selected').length).toBeGreaterThan(0)
    ping.setReachable(true)
    window.dispatchEvent(new Event('online')) // the armed retry
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryAllByText('1 selected')).toHaveLength(0))
  })

  // Another action's refresh cancels the armed retry of a bulk write whose probe failed (afterBulk's onRefreshed never runs): the submitted row must still
  // leave the selection when fresh rows arrive, not stay selected for a resubmit.
  it('bulk Mark read with the server unreachable, then ANOTHER action refreshes: the submitted row leaves the selection when fresh rows arrive', async () => {
    ping.setReachable(false)
    const { rerender } = mount()
    fireEvent.click(screen.getByLabelText('Select notification: Row title'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark read' })[0])
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(screen.getAllByText('1 selected').length).toBeGreaterThan(0)
    ping.setReachable(true)
    fireEvent.click(screen.getByText('swipe-mark-read')) // its own refresh supersedes the bulk retry
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(<InboxClient rows={[{ ...row }]} tab="all" page={1} perPage={25} total={1} prevHref={null} nextHref={null} />) // fresh props
    await waitFor(() => expect(screen.queryAllByText('1 selected')).toHaveLength(0))
  })

  it('swipe Mark read passes revalidate:false and refreshes once', async () => {
    mount()
    fireEvent.click(screen.getByText('swipe-mark-read'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(markReadUnified).toHaveBeenCalledWith([{ source: 'admin', id: 'n1' }], { revalidate: false })
  })

  // Lesson 6 / h34: a REJECTED write may have landed. Fixed sentence + one probed repaint; nothing is refreshed (no hard reload) while the server is unreachable.
  it('a rejected bulk Mark read with the server unreachable: fixed sentence, connection toast, no refresh, controls unlock', async () => {
    ping.setReachable(false)
    markReadUnified.mockRejectedValueOnce(new Error('Failed to fetch'))
    mount()
    fireEvent.click(screen.getByLabelText('Select notification: Row title'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark read' })[0])
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Mark read failed — check your connection and try again. It may already be saved.'))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected swipe Mark read with the server reachable: one probed refresh', async () => {
    markReadUnified.mockRejectedValueOnce(new Error('boom'))
    mount()
    fireEvent.click(screen.getByText('swipe-mark-read'))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Mark read failed — check your connection and try again. It may already be saved.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
