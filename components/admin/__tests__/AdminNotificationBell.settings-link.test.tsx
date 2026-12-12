// components/admin/__tests__/AdminNotificationBell.settings-link.test.tsx
//
// The bell's gear opens the ORGANISATION-wide rules page, so its name says so
// (the personal toggles live on Account & settings).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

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

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia
})
afterEach(() => cleanup())

describe('AdminNotificationBell gear', () => {
  it('is named for the organisation-wide rules page it opens', () => {
    render(<AdminNotificationBell unreadCount={0} recent={[]} userId="u1" />)
    const gear = screen.getByRole('link', { name: 'Notification rules (organisation)' })
    expect(gear.getAttribute('href')).toBe('/dashboard/admin/notifications/settings')
    expect(gear.getAttribute('title')).toBe('Notification rules (organisation)')
  })
})
