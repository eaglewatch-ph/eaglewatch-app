// @vitest-environment jsdom
// The per-section ↻ button refreshes through useSafeRefresh: probe first, refresh once when the server answers,
// and with the server unreachable show the connection toast instead of a refresh whose own request would hard-reload the page.
import { Suspense, use, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh }),
  usePathname: () => '/x',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/components/admin/queue-page/BulkSelectionContext', () => ({
  useBulkSelection: () => ({ bulkMode: false, selection: { mode: 'ids', ids: [] }, toggleRow: vi.fn(), togglePage: vi.fn() }),
}))

import StatusSection from '@/components/admin/queue-page/StatusSection'

const taxonomy = { id: 'pending', label: 'Pending', tone: 'yellow', emptyTitle: 'Nothing pending', emptyBody: 'All caught up.' } as never
const props = {
  taxonomy, rows: [], totalRows: 0, page: 1, perPage: 25, prevHref: null, nextHref: null, onPerPageChange: vi.fn(),
  columns: [], mobileFields: { primary: () => null } as never, getRowId: (r: { id: string }) => r.id, hasFilters: false,
} as object as React.ComponentProps<typeof StatusSection>

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing(); refresh.mockReset(); vi.mocked(toast.error).mockClear() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('StatusSection per-section refresh', () => {
  it('probes, then refreshes once', async () => {
    render(<StatusSection {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh pending section' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(ping.pings()).toBe(1)
  })

  it('server unreachable: no refresh, the connection toast is shown, the button unlocks', async () => {
    ping.setReachable(false)
    render(<StatusSection {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh pending section' }))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh pending section' })).toBeEnabled())
  })

  // #2184: the section's dimming / spinner (isRefreshing) spans the refresh itself, not only the probe: a refresh still waiting on the server
  // keeps the button disabled and spinning until the fresh rows land.
  it('stays disabled and spinning until the refreshed rows land', async () => {
    let startServerRefresh!: () => void
    let landRows!: () => void
    refresh.mockImplementation(() => startServerRefresh())
    function Rows({ gate }: { gate: Promise<void> | null }) { if (gate) use(gate); return null }
    function Harness() {
      const [gate, setGate] = useState<Promise<void> | null>(null)
      startServerRefresh = () => setGate(new Promise<void>((resolve) => { landRows = resolve }))
      return (<><StatusSection {...props} /><Suspense fallback={null}><Rows gate={gate} /></Suspense></>)
    }
    render(<Harness />)
    const btn = () => screen.getByRole('button', { name: 'Refresh pending section' })
    fireEvent.click(btn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(btn()).toBeDisabled()
    expect(btn().querySelector('.animate-spin')).not.toBeNull()
    await act(async () => { landRows() })
    await waitFor(() => expect(btn()).toBeEnabled())
  })
})
