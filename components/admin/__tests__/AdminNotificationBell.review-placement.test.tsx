// components/admin/__tests__/AdminNotificationBell.review-placement.test.tsx
//
// A loan return check (the nightly job closed a loan without moving the guard) carries a server-built "Review placement" action; the bell
// renders it as given, beside Open, with the Assignment Order review href for that guard. Other notices get no such link.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { adminNotificationActions } from '@/lib/notifications/admin-notification-href'
import type { BellItem } from '../AdminNotificationBell'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => {
    const channel: Record<string, unknown> = {}
    channel.on = () => channel
    channel.subscribe = () => channel
    return { channel: () => channel, removeChannel: vi.fn() }
  },
}))
vi.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/lib/notifications/unified-read-actions', () => ({ markReadUnified: vi.fn(), markUnreadUnified: vi.fn() }))
vi.mock('@/lib/notifications/inbox-read-actions', () => ({ markAllRead: vi.fn() }))
vi.mock('@/app/dashboard/admin/notifications/actions', () => ({ acknowledgeNotifications: vi.fn() }))
vi.mock('@/lib/notifications/bell-refresh-action', () => ({ refreshBellData: vi.fn() }))

import { AdminNotificationBell } from '../AdminNotificationBell'

const GUARD = '11111111-1111-4111-8111-111111111111'
const payload = { guard_id: GUARD }

function item(over: Partial<BellItem>): BellItem {
  return {
    id: 'n1', source: 'admin', type: 'deployment.loan_return_check', label: 'Loan return check', severity: 'medium', topic: 'deployment',
    title: 'Loan return needs a check', body: 'The guard was not moved back.', payload, created_at: '2026-11-10T00:00:00Z', detachment_id: null,
    resource_type: null, resource_id: null, status: 'unread', pending: true, action_required: false, read_by_me: false, archived: false,
    acknowledged_at: null, acknowledged_by_name: null, href: null, actions: [], ...over,
  }
}

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia
})
afterEach(() => cleanup())

describe('AdminNotificationBell: Review placement on a loan return check', () => {
  it('shows the action link with the Assignment Order review href for that guard', () => {
    const actions = adminNotificationActions('deployment.loan_return_check', payload)
    render(<AdminNotificationBell unreadCount={1} recent={[item({ actions })]} userId="u1" />)
    fireEvent.click(screen.getByRole('button', { name: /Loan return needs a check/ })) // expand the row: the action row shows with it
    const link = screen.getByRole('link', { name: 'Review placement' })
    expect(link.getAttribute('href')).toBe(`/dashboard/admin/deployment/guard-movement?new=${GUARD}&type=assignment_order&review=placement`)
  })

  it('a notice with no server-built action shows none', () => {
    render(<AdminNotificationBell unreadCount={1} recent={[item({ type: 'deployment.loan_return_errors', actions: adminNotificationActions('deployment.loan_return_errors', payload) })]} userId="u1" />)
    fireEvent.click(screen.getByRole('button', { name: /Loan return needs a check/ }))
    expect(screen.queryByRole('link', { name: 'Review placement' })).toBeNull()
  })
})
