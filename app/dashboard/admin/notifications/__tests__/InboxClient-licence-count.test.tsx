// The admin inbox renders the backlog digest through the real DigestBody and has no sibling link renderer: the licence count line is
// plain text there (no <a> for it), and it stays visible while the guard rows are collapsed.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import InboxClient, { type InboxRow } from '../InboxClient'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/notifications',
}))
vi.mock('@/lib/notifications/unified-read-actions', () => ({ markReadUnified: vi.fn(), markUnreadUnified: vi.fn() }))
vi.mock('@/lib/notifications/inbox-read-actions', () => ({ unacknowledgeNotification: vi.fn() }))
vi.mock('../actions', () => ({ acknowledgeNotifications: vi.fn() }))
vi.mock('sonner', () => ({ toast: vi.fn() }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/notifications/NotificationFactsStrip', () => ({ NotificationFactsStrip: () => null }))
vi.mock('@/components/admin/queue-page/SwipeActionsRow', () => ({
  SwipeRowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SwipeActionsRow: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const LINE = 'Licences: 5 expired — see the Licences list'
const rows = Array.from({ length: 8 }, (_, i) => `Guard ${i} — NBI — worst ${i + 1} days overdue`)
const row: InboxRow = {
  id: 'n1', source: 'admin', type: 'doc201.expired_backlog_digest', label: 'L', severity: 'low', topic: 'x', title: 'Digest title',
  body: ['— Under a year (8 guards) —', ...rows, LINE].join('\n'), payload: null, created_at: '2026-10-01T00:00:00Z', detachment_id: null,
  resource_type: null, resource_id: null, status: 'unread', pending: true, action_required: false, read_by_me: false,
  archived: false, acknowledged_at: null, acknowledged_by_name: null, href: null, actions: [],
}

afterEach(cleanup)

describe('admin InboxClient — licence count line', () => {
  it('shows the line as plain text (not a link), visible on a collapsed digest with 8 guard rows', () => {
    const { container } = render(<InboxClient rows={[row]} tab="all" page={1} perPage={25} total={1} prevHref={null} nextHref={null} />)
    expect(screen.getByText(LINE)).toBeTruthy()
    expect(screen.getByText('Show all 8 guards')).toBeTruthy()
    expect(container.querySelector('a[href*="tab=licences"]')).toBeNull()
    expect(screen.getByText(LINE).closest('a')).toBeNull()
  })
})
