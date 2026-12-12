// components/dashboard/__tests__/ActionInboxCard.unavailable.test.tsx
// items === null = the inbox read failed: the card must say so, never look like "nothing to do".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { ActionInboxCard } from '@/components/dashboard/ActionInboxCard'

const h = vi.hoisted(() => ({
  event: null as null | { type: 'insert' | 'update'; row: Record<string, unknown>; seq: number },
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  markInboxSeen: vi.fn(async () => {}),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('@/lib/hooks/useDashboardRealtime', () => ({ useDashboardRealtime: () => ({ latestInboxEvent: h.event }) }))
vi.mock('@/lib/dashboard/actions/inbox', () => ({
  getInboxItems: vi.fn(), acknowledgeNotification: vi.fn(), acknowledgeNotifications: vi.fn(), restoreNotifications: vi.fn(),
}))
vi.mock('@/lib/dashboard/user-prefs', () => ({ markInboxSeen: h.markInboxSeen, setInboxPriorityFilter: vi.fn(async () => {}) }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/components/shortcuts/ShortcutsContext', () => ({ useShortcutSection: () => {} }))
vi.mock('@/components/shortcuts/SingleKeyShortcuts', () => ({ useSingleKeyShortcutsEnabled: () => false }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const ROW = { id: 'n1', type: 'cron_alert', priority: 'high', title: 'Cron down', body: 'b', detachment_id: null,
              resource_type: null, resource_id: null, created_at: '2026-10-29T00:00:00Z', status: 'unread' }
// hiddenKinds [] = switches known, so a live INSERT would normally be admitted straight away
const BASE = { newSinceLabel: null, initialPriorityFilter: 'all' as const, hiddenKinds: [] as string[] }

describe('ActionInboxCard: inbox unavailable (items === null)', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { ping = stubPing(); h.event = null; h.refresh.mockReset(); h.breadcrumb.mockReset(); h.markInboxSeen.mockClear(); vi.mocked(toast.error).mockClear() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it('says the inbox is unavailable and never shows the empty-state copy or a 0 count', () => {
    render(<ActionInboxCard {...BASE} items={null} />)
    expect(screen.getByText('Inbox unavailable — reload to try again.')).toBeInTheDocument()
    expect(screen.queryByText(/Inbox zero/)).toBeNull()
    expect(screen.queryByText(/No outstanding/)).toBeNull()
    expect(screen.queryByText(/\d+ unread/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Clear all/ })).toBeNull()
  })

  it('a real empty list still shows the empty state (CONTROL)', () => {
    render(<ActionInboxCard {...BASE} items={[]} />)
    expect(screen.getByText(/Inbox zero/)).toBeInTheDocument()
    expect(screen.getByText('0 unread')).toBeInTheDocument()
    expect(screen.queryByText(/Inbox unavailable/)).toBeNull()
  })

  it('Try again records the breadcrumb and refreshes the route once', async () => {
    render(<ActionInboxCard {...BASE} items={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'dashboard:inbox-load')
  })

  it('Try again with the server unreachable: no refresh, the connection toast is shown, the unavailable line stays', async () => {
    ping.setReachable(false)
    render(<ActionInboxCard {...BASE} items={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Inbox unavailable — reload to try again.')).toBeInTheDocument()
  })

  it('a live INSERT while unknown keeps the unavailable state (no partial list that looks complete)', () => {
    const { rerender } = render(<ActionInboxCard {...BASE} items={null} />)
    h.event = { type: 'insert', row: ROW, seq: 1 }
    rerender(<ActionInboxCard {...BASE} items={null} />)
    expect(screen.getByText('Inbox unavailable — reload to try again.')).toBeInTheDocument()
    expect(screen.queryByText(/\d+ unread/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Clear all/ })).toBeNull()
  })

  it('does not mark the inbox as seen while the list could not be read', async () => {
    render(<ActionInboxCard {...BASE} items={null} />)
    await act(async () => { await Promise.resolve() })
    expect(h.markInboxSeen).not.toHaveBeenCalled()
  })

  it('after a successful refresh (items arrive) the list replaces the unavailable line', async () => {
    const { rerender } = render(<ActionInboxCard {...BASE} items={null} />)
    rerender(<ActionInboxCard {...BASE} items={[{ ...ROW } as never]} />)
    expect(screen.queryByText(/Inbox unavailable/)).toBeNull()
    expect(screen.getByText('1 unread')).toBeInTheDocument()
    await act(async () => { await Promise.resolve() })
    expect(h.markInboxSeen).toHaveBeenCalledTimes(1)
  })
})
