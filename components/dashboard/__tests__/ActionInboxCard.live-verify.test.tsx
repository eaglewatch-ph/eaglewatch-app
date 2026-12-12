// components/dashboard/__tests__/ActionInboxCard.live-verify.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { ActionInboxCard } from '@/components/dashboard/ActionInboxCard'

const h = vi.hoisted(() => ({
  event: null as null | { type: 'insert' | 'update'; row: Record<string, unknown>; seq: number },
  getInboxItems: vi.fn(),
}))
vi.mock('@/lib/hooks/useDashboardRealtime', () => ({ useDashboardRealtime: () => ({ latestInboxEvent: h.event }) }))
vi.mock('@/lib/dashboard/actions/inbox', () => ({
  getInboxItems: h.getInboxItems,
  acknowledgeNotification: vi.fn(), acknowledgeNotifications: vi.fn(), restoreNotifications: vi.fn(),
}))
vi.mock('@/lib/dashboard/user-prefs', () => ({ markInboxSeen: vi.fn(async () => {}), setInboxPriorityFilter: vi.fn(async () => {}) }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/components/shortcuts/ShortcutsContext', () => ({ useShortcutSection: () => {} }))
vi.mock('@/components/shortcuts/SingleKeyShortcuts', () => ({ useSingleKeyShortcutsEnabled: () => false }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const ROW = { id: 'n1', type: 'cron_alert', priority: 'high', title: 'Cron down', body: 'b', detachment_id: null,
              resource_type: null, resource_id: null, created_at: '2026-10-29T00:00:00Z', status: 'unread' }
// hiddenKinds === null = the admin's switches could not be read => every live INSERT is verified against getInboxItems()
const PROPS = { items: [], newSinceLabel: null, initialPriorityFilter: 'all' as const, hiddenKinds: null }
const announced = () => document.getElementById('inbox-announce')?.textContent ?? ''
const deferred = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r }); return { promise, resolve } }
// First act flushes the verification promise and React's commit (which schedules the announcer timer); the second runs the 1500 ms announcer debounce.
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
}

describe('ActionInboxCard: delayed live verification (unknown switches)', () => {
  beforeEach(() => { vi.useFakeTimers(); h.event = null; h.getInboxItems.mockReset() })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('CONTROL: with no newer event the verified row is admitted and announced', async () => {
    const d = deferred<{ id: string }[]>()
    h.getInboxItems.mockReturnValueOnce(d.promise)
    const { rerender } = render(<ActionInboxCard {...PROPS} />)
    h.event = { type: 'insert', row: ROW, seq: 1 }
    rerender(<ActionInboxCard {...PROPS} />)
    expect(h.getInboxItems).toHaveBeenCalledTimes(1)
    expect(screen.getByText('0 unread')).toBeInTheDocument()          // not admitted before the verification answers
    d.resolve([{ id: 'n1' }])
    await settle()
    expect(screen.getByText('1 unread')).toBeInTheDocument()
    expect(announced()).toBe('1 new high notification: Cron down')
  })

  it('an acknowledgement UPDATE that arrives while the verification is in flight is not undone when the old answer comes back true', async () => {
    const d = deferred<{ id: string }[]>()
    h.getInboxItems.mockReturnValueOnce(d.promise)
    const { rerender } = render(<ActionInboxCard {...PROPS} />)
    h.event = { type: 'insert', row: ROW, seq: 1 }
    rerender(<ActionInboxCard {...PROPS} />)
    // another admin acknowledges the notice; this tab never touched it, so pendingAckIdsRef does not know it
    h.event = { type: 'update', row: { ...ROW, status: 'acknowledged' }, seq: 2 }
    rerender(<ActionInboxCard {...PROPS} />)
    // the delayed verification answers "yes, it is in the filtered unread list" (it was read BEFORE the acknowledgement committed)
    d.resolve([{ id: 'n1' }])
    await settle()
    expect(screen.getByText('0 unread')).toBeInTheDocument()          // not re-inserted
    expect(announced()).toBe('')                                      // and not announced
  })
})
