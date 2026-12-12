import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor, act, cleanup } from '@testing-library/react'

// Ruling C10: the REAL emitter and the REAL subscriber (no mock of supervisor-bell-events), so a wiring regression
// between emit's payload and the inbox's skip rule cannot hide behind a captured callback.
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ markNotificationRead: vi.fn(), markNotificationDismissed: vi.fn() }))
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
import { InboxList } from '../InboxList'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { emitSupervisorBellChange } from '@/lib/notifications/supervisor-bell-events'
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
beforeEach(() => { refresh.mockReset(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('InboxList + the real bell emitter', () => {
  it('a same-tab navigating emit does not refresh; a plain emit refreshes exactly once', async () => {
    render(<InboxList items={[]} nowMs={0} />)
    await act(async () => { emitSupervisorBellChange({ navigating: true }) }); await flush()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { emitSupervisorBellChange() })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await flush()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
