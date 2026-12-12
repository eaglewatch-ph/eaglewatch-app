// A loan return check carries a server-built "Review placement" action; the inbox renders it as given, with the Assignment Order review
// href for that guard. Other notices get no such link.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { adminNotificationActions } from '@/lib/notifications/admin-notification-href'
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
vi.mock('@/components/notifications/ExpandableBody', () => ({ ExpandableBody: () => null }))
vi.mock('@/components/notifications/DigestBody', () => ({ DigestBody: () => null }))
vi.mock('@/components/admin/queue-page/SwipeActionsRow', () => ({
  SwipeRowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SwipeActionsRow: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const GUARD = '11111111-1111-4111-8111-111111111111'
const payload = { guard_id: GUARD }

const row = (over: Partial<InboxRow>): InboxRow => ({
  id: 'n1', source: 'admin', type: 'deployment.loan_return_check', label: 'Loan return check', severity: 'medium', topic: 'deployment',
  title: 'Loan return needs a check', body: 'b', payload, created_at: '2026-11-10T00:00:00Z', detachment_id: null, resource_type: null,
  resource_id: null, status: 'unread', pending: true, action_required: false, read_by_me: false, archived: false, acknowledged_at: null,
  acknowledged_by_name: null, href: null, actions: [], ...over,
})

const mount = (rows: InboxRow[]) =>
  render(<InboxClient rows={rows} tab="all" page={1} perPage={25} total={rows.length} prevHref={null} nextHref={null} />)

afterEach(cleanup)

describe('InboxClient: Review placement on a loan return check', () => {
  it('shows the action link with the Assignment Order review href for that guard', () => {
    mount([row({ actions: adminNotificationActions('deployment.loan_return_check', payload) })])
    const link = screen.getByRole('link', { name: /Review placement/ })
    expect(link.getAttribute('href')).toBe(`/dashboard/admin/deployment/guard-movement?new=${GUARD}&type=assignment_order&review=placement`)
  })

  it('a notice with no server-built action shows none', () => {
    mount([row({ type: 'deployment.loan_return_errors', actions: adminNotificationActions('deployment.loan_return_errors', payload) })])
    expect(screen.queryByRole('link', { name: /Review placement/ })).toBeNull()
  })
})
