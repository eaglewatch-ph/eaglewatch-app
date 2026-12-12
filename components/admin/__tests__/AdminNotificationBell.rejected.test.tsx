// components/admin/__tests__/AdminNotificationBell.rejected.test.tsx
//
// A bell write whose server-action call REJECTS (network drop, deploy) shows a fixed sentence and a breadcrumb, never crashes into the
// error boundary, and re-reads once through useSafeRefresh: with the server unreachable nothing is refreshed and the connection toast shows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

const h = vi.hoisted(() => ({ refresh: vi.fn(), markAllRead: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))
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
vi.mock('@/lib/notifications/inbox-read-actions', () => ({ markAllRead: (...a: unknown[]) => h.markAllRead(...a) }))
vi.mock('@/app/dashboard/admin/notifications/actions', () => ({ acknowledgeNotifications: vi.fn() }))
vi.mock('@/lib/notifications/bell-refresh-action', () => ({ refreshBellData: vi.fn() }))

import { AdminNotificationBell } from '../AdminNotificationBell'

const MAYBE = 'Mark all read failed — check your connection and try again. It may already be marked read.'
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

const markAll = () => screen.getByRole('button', { name: 'Mark all read' })

describe('AdminNotificationBell: Mark all read rejects', () => {
  it('fixed sentence + breadcrumb, never the exception text, and ONE probed refresh', async () => {
    h.markAllRead.mockRejectedValueOnce(new Error('Failed to find Server Action "abc"'))
    render(<AdminNotificationBell unreadCount={2} recent={[]} userId="u1" />)
    fireEvent.click(markAll())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'bell:mark-all-read')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('server unreachable: the fixed sentence and the connection toast show, NO refresh', async () => {
    ping.setReachable(false)
    h.markAllRead.mockRejectedValueOnce(new Error('boom'))
    render(<AdminNotificationBell unreadCount={2} recent={[]} userId="u1" />)
    fireEvent.click(markAll())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(2)
  })
})

// #2066: a signed-out rejection (the middleware's 401) shows the signed-out note and does NOT re-read (the page GET would redirect to /login).
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

describe('AdminNotificationBell: Mark all read rejected as signed out', () => {
  it('shows the signed-out note, never the connection sentence, and does not refresh', async () => {
    h.markAllRead.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<AdminNotificationBell unreadCount={2} recent={[]} userId="u1" />)
    fireEvent.click(markAll())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    expect(toast.error).not.toHaveBeenCalledWith(MAYBE)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
  })
})
