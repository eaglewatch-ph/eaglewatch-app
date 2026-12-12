import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { MouseEvent, ReactNode } from 'react'

// The portal's shared unread count (bell, tab / bottom-bar badges, home Inbox
// card) must follow the inbox: after every write — success, returned error or
// rejection (a rejected call may still have landed) — InboxList asks it to
// re-read. Also when a <Link> click marks read while navigating away: the
// provider lives in the portal layout, so the badge on the next page is right.
// A re-read, never an optimistic -1: a row can take a read AND a dismiss at
// once, and two -1s for one notification would undercount.

const mocks = vi.hoisted(() => ({
  refreshUnread: vi.fn(), markRead: vi.fn(), dismiss: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ markNotificationRead: mocks.markRead, markNotificationDismissed: mocks.dismiss }))
vi.mock('@/components/notifications/UnreadNotificationsProvider', () => ({
  useUnreadNotifications: () => ({ unread: 2, refresh: mocks.refreshUnread, begin: vi.fn() }),
}))
vi.mock('next/link', () => ({
  default: ({ href, onClick, children, className }: { href: string; onClick?: (e: MouseEvent) => void; children: ReactNode; className?: string }) => (
    <a href={href} className={className} onClick={(e) => { onClick?.(e); e.preventDefault() }}>{children}</a>
  ),
}))

import { InboxList, type InboxNotification } from '../InboxList'

const NOW = Date.parse('2026-10-06T00:00:00Z')
const mk = (id: string, over: Partial<InboxNotification> = {}): InboxNotification => ({
  id, kind: 'generic.note', priority: 'medium', title: `Title ${id}`, body: '', payload: {},
  read_at: null, dismissed_at: null, detachment_id: null, detachment_name: null, topic: null,
  created_at: '2026-10-05T23:00:00Z', ...over,
})
const LINKED = mk('l', { kind: 'dar.submitted', detachment_id: 'det-1', payload: { work_date: '2026-10-05' } })

beforeEach(() => { vi.resetAllMocks() })

describe('InboxList keeps the shared unread count in step', () => {
  it.each([
    ['ok', () => Promise.resolve({ ok: true })],
    ['returned error', () => Promise.resolve({ error: 'boom' })],
    ['rejection', () => Promise.reject(new Error('Failed to find Server Action'))],
  ])('mark read (%s): the count re-reads once, after the write', async (_name, result) => {
    mocks.markRead.mockImplementation(result)
    render(<InboxList items={[mk('a')]} nowMs={NOW} />)
    expect(mocks.refreshUnread).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByTitle('Mark read')) })
    await waitFor(() => expect(mocks.refreshUnread).toHaveBeenCalledTimes(1))
  })

  it.each([
    ['ok', () => Promise.resolve({ ok: true })],
    ['returned error', () => Promise.resolve({ error: 'boom' })],
    ['rejection', () => Promise.reject(new Error('offline'))],
  ])('dismiss (%s): the count re-reads once, after the write', async (_name, result) => {
    mocks.dismiss.mockImplementation(result)
    render(<InboxList items={[mk('a')]} nowMs={NOW} />)
    await act(async () => { fireEvent.click(screen.getByTitle('Dismiss')) })
    await waitFor(() => expect(mocks.refreshUnread).toHaveBeenCalledTimes(1))
  })

  it('does not re-read before the write has landed', async () => {
    let finish!: (v: unknown) => void
    mocks.markRead.mockReturnValue(new Promise((r) => { finish = r }))
    render(<InboxList items={[mk('a')]} nowMs={NOW} />)
    await act(async () => { fireEvent.click(screen.getByTitle('Mark read')) })
    expect(mocks.refreshUnread).not.toHaveBeenCalled()
    await act(async () => { finish({ ok: true }) })
    await waitFor(() => expect(mocks.refreshUnread).toHaveBeenCalledTimes(1))
  })

  it('a link tap that navigates away still re-reads the count', async () => {
    mocks.markRead.mockResolvedValue({ ok: true })
    render(<InboxList items={[LINKED]} nowMs={NOW} />)
    await act(async () => { fireEvent.click(screen.getByText('Title l')) })
    await waitFor(() => expect(mocks.markRead).toHaveBeenCalledWith('l'))
    await waitFor(() => expect(mocks.refreshUnread).toHaveBeenCalledTimes(1))
  })
})
