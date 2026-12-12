import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, waitFor, renderHook, act } from '@testing-library/react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'

const refreshMock = vi.fn()
let mockSearchParams = new URLSearchParams('')
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock, replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => '/dashboard/admin/test',
}))
const toastError = vi.fn()
// dismiss: noteServerReached() dismisses the connection-lost toast by id.
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => toastError(...a), dismiss: vi.fn() } }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({
  useDisplayPrefs: () => ({ tableDensity: 'comfortable' }),
}))
// FilterBar pulls in heavy deps not relevant to optimistic wiring — stub it.
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))

type Row = { id: string; status: string; name: string }

function makeConfig(onTransition: QueuePageConfig<Row>['onTransition']): QueuePageConfig<Row> {
  return {
    title: 'Test',
    statusTaxonomy: [
      { id: 'pending', label: 'Pending', tone: 'pending' },
      { id: 'acknowledged', label: 'Acknowledged', tone: 'acknowledged' },
    ],
    allowedTransitions: { pending: ['acknowledged'], acknowledged: [] },
    transitionsRequiringReason: new Set(),
    transitionsWithOptionalReason: new Set(),
    columns: [
      { id: 'name', label: 'Name', render: (r) => <span>{r.name}</span> },
      { id: 'status', label: 'Status', render: (r) => <span>{r.status}</span> },
    ],
    mobileFields: { primary: (r) => <span>{r.name}</span>, secondary: () => null },
    filterConfig: { searchPlaceholder: 'Search', pills: [] } as never,
    onTransition,
    optimistic: { applyStatus: (r, to) => ({ ...r, status: to }) },
    keyboardShortcuts: true,
    primaryActionTarget: 'acknowledged',
  }
}

const sections = [
  {
    taxonomy: { id: 'pending', label: 'Pending', tone: 'pending' as const },
    rows: [{ id: 'a', status: 'pending', name: 'Alpha' }],
    totalRows: 1, page: 1, perPage: 20, prevHref: null, nextHref: null,
  },
  {
    taxonomy: { id: 'acknowledged', label: 'Acknowledged', tone: 'acknowledged' as const },
    rows: [] as Row[],
    totalRows: 0, page: 1, perPage: 20, prevHref: null, nextHref: null,
  },
]

function renderShell(config: QueuePageConfig<Row>, withSections: typeof sections = sections) {
  return render(
    <QueueOptimisticProvider>
      <QueuePageShell<Row>
        config={config}
        sections={withSections}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.status}
        searchValue=""
        activePillId={null}
        detachmentId={null}
        onSearchCommit={() => {}}
        onPillCommit={() => {}}
        onDetachmentCommit={() => {}}
        onPerPageCommit={() => {}}
      />
    </QueueOptimisticProvider>,
  )
}

function triggerApproveOnFirstRow() {
  // KeyboardShortcutLayer binds a window keydown listener. j focuses the first
  // row; a fires the primary action (→ 'acknowledged').
  fireEvent.keyDown(window, { key: 'j' })
  fireEvent.keyDown(window, { key: 'a' })
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  refreshMock.mockClear(); toastError.mockClear(); cleanup()
  mockSearchParams = new URLSearchParams('')
  ping = stubPing() // the server answers; every refresh probes /api/public/ping first
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('QueuePageShell optimistic transitions', () => {
  it('relocates the row into the target section, dimmed, while the action is in flight', async () => {
    const onTransition = vi.fn(() => new Promise<never>(() => {})) // never settles
    renderShell(makeConfig(onTransition as never))
    triggerApproveOnFirstRow()
    await waitFor(() => {
      const row = document.querySelector('tr[data-row-focus="a"]')!
      expect(row).toBeTruthy()
      expect(row.getAttribute('aria-busy')).toBe('true')
    })
    expect(onTransition).toHaveBeenCalledWith('a', 'pending', 'acknowledged', undefined)
  })

  // Catches: keyboard approve sending the section id ('rbtd_pending') as the row's from-status.
  it('a section whose id differs from its status: keyboard approve sends the status as fromStatus', async () => {
    const onTransition = vi.fn(() => new Promise<never>(() => {}))
    const split = [
      { ...sections[0], taxonomy: { id: 'rbtd_pending', status: 'pending', label: 'Pending approval', tone: 'pending' as const } },
      sections[1],
    ]
    renderShell(makeConfig(onTransition as never), split)
    triggerApproveOnFirstRow()
    await waitFor(() => expect(onTransition).toHaveBeenCalledWith('a', 'pending', 'acknowledged', undefined))
  })

  it('calls router.refresh on success and shows no toast', async () => {
    const onTransition = vi.fn(async () => ({ ok: true as const }))
    renderShell(makeConfig(onTransition))
    triggerApproveOnFirstRow()
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(toastError).not.toHaveBeenCalled()
  })

  it('shows an error toast and does NOT refresh on failure (runner failure contract)', async () => {
    const onTransition = vi.fn(async () => ({ ok: false as const, error: 'Funnel rejected' }))
    renderShell(makeConfig(onTransition))
    triggerApproveOnFirstRow()
    // The shell-runner's failure contract: surface the server message via a
    // single toast.error and do NOT call router.refresh (so the failed write
    // isn't masked as success). Both are reliably observable in jsdom.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Funnel rejected', { duration: 5000 }))
    expect(refreshMock).not.toHaveBeenCalled()
    // NOTE: the *visual* snap-back (row returns to its source section, un-dimmed)
    // is guaranteed by React's `useOptimistic` reverting when the transition
    // completes — but jsdom/RTL does not reliably re-commit that transition-end
    // re-render on the no-refresh failure path, so the DOM-revert assertion lives
    // in the real-browser verification (Task 7) instead, where it is observable.
  })
})

// #2109: the legacy await-then-refresh path (no optimistic config) repaints through the safe refresh too.
describe('QueuePageShell legacy transition path (no optimistic config)', () => {
  const legacy = (fn: QueuePageConfig<Row>['onTransition']) => ({ ...makeConfig(fn), optimistic: undefined })

  it('ok: refreshes through the probe', async () => {
    renderShell(legacy(vi.fn(async () => ({ ok: true as const }))))
    triggerApproveOnFirstRow()
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    renderShell(legacy(vi.fn(async () => ({ ok: true as const }))))
    triggerApproveOnFirstRow()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await settleProbes()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('a returned error toasts and does NOT refresh when nothing is owed', async () => {
    renderShell(legacy(vi.fn(async () => ({ ok: false as const, error: 'Denied' }))))
    triggerApproveOnFirstRow()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Denied', { duration: 5000 }))
    await settleProbes()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('a returned error toasts AND refreshes exactly once when an earlier rejected attempt left a refresh owed', async () => {
    // The earlier attempt: a caller's onTransition whose call REJECTED (network failure) and whose own safe refresh found the server
    // unreachable, so it left the connection-lost toast up and the online retry armed (the same setup as safe-refresh.owed.test.tsx).
    // (A mock onTransition that throws here would be an unhandled rejection: the real caller catches it itself, so it is played by this hook.)
    ping.setReachable(false)
    const owing = renderHook(() => useSafeRefresh())
    await act(async () => { await owing.result.current({ message: 'unsaved' }) })
    expect(toastError).toHaveBeenCalledTimes(1) // the connection-lost toast
    expect(refreshMock).not.toHaveBeenCalled()
    toastError.mockClear()

    // The server is back; the second attempt RETURNS an error (nothing written), which proves the server answered but revalidated nothing.
    ping.setReachable(true)
    renderShell(legacy(vi.fn(async () => ({ ok: false as const, error: 'Denied' }))))
    triggerApproveOnFirstRow()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Denied', { duration: 5000 }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refreshMock).toHaveBeenCalledTimes(1) // one refresh, not one per hook instance
  })
})
