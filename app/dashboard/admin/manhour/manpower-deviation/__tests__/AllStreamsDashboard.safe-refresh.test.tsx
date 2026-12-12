// @vitest-environment jsdom
// h34 (#2109 sweep): after a review or a bulk review returns, AllStreamsDashboard repaints through useSafeRefresh, never a bare router.refresh():
// ok -> one refresh through the ping probe; ok with the server unreachable -> no router.refresh; a returned error -> its text, and a refresh only
// when an earlier rejected attempt left one owed. A STALE answer (`stale: true`: someone else already decided the row; nothing written) repaints
// even when nothing was owed, and for a single review the dialog closes while the message stays up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

const h = vi.hoisted(() => ({ refresh: vi.fn(), review: vi.fn(), bulk: vi.fn() }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/manhour/manpower-deviation',
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../duty-gaps-actions', () => ({
  reviewExtension: (...a: unknown[]) => h.review(...a), reviewUndertime: vi.fn(), reviewUnmanned: vi.fn(),
  bulkReviewExtensions: (...a: unknown[]) => h.bulk(...a), bulkReviewUndertime: vi.fn(), bulkReviewUnmanned: vi.fn(),
  getExtensionRow: vi.fn(), getUndertimeRow: vi.fn(), getUnmannedRow: vi.fn(),
}))
// Open dialogs render one confirm button that submits a note, the way the real one does.
vi.mock('../BulkConfirmDialog', () => ({
  default: ({ open, onConfirm }: { open: boolean; onConfirm: (note: string) => void }) =>
    open ? <button onClick={() => onConfirm('a note')}>confirm</button> : null,
}))
vi.mock('../UrgentDetailSheet', () => ({ default: () => null }))
vi.mock('../ExtensionExpandedPanel', () => ({ default: () => null }))
vi.mock('../UndertimeExpandedPanel', () => ({ default: () => null }))
vi.mock('../UnmannedExpandedPanel', () => ({ default: () => null }))

import AllStreamsDashboard from '../AllStreamsDashboard'

const ROW = { id: 'e1', stream: 'extensions' as const, daysPending: 2, label: 'Site One · Guard A' }

function dashboard(rows: typeof ROW[]) {
  return (
    <AllStreamsDashboard
      summaries={[]} urgentRows={rows} urgentTotal={rows.length} urgentN={5} urgentPage={1} urgentStream="all" feedEntries={[]}
      isAdmin canEdit driftCount={0} today="2026-10-09" nowMs={Date.parse('2026-10-09T00:00:00Z')}
    />
  )
}
function mount(rows: typeof ROW[] = [ROW]) { return render(dashboard(rows)) }
const ROW2 = { ...ROW, id: 'e2', label: 'Site Two · Guard B' }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  h.refresh.mockReset(); h.review.mockReset(); h.bulk.mockReset(); vi.clearAllMocks()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

/** An earlier REJECTED attempt with the server unreachable: the connection-lost toast is up and the online retry armed, so a refresh is owed. */
async function leaveARefreshOwed() {
  ping.setReachable(false)
  const owing = renderHook(() => useSafeRefresh())
  await act(async () => { await owing.result.current({ message: 'unsaved' }) })
  toast.error.mockClear()
  ping.setReachable(true)
}

async function reviewOne() {
  mount()
  fireEvent.click(screen.getByLabelText(/^Approve extensions/))
  fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))
}

async function reviewSelected() {
  mount()
  fireEvent.click(screen.getByLabelText(/^Select extensions/))
  fireEvent.click(screen.getByRole('button', { name: 'Approve' })) // the floating bar's (the row's own is labelled "Approve extensions …")
  fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))
}

describe('AllStreamsDashboard single review', () => {
  it('ok: refreshes once through the probe', async () => {
    h.review.mockResolvedValue({})
    await reviewOne()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
    expect(h.review).toHaveBeenCalledWith('e1', 'approved', 'a note')
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.review.mockResolvedValue({})
    await reviewOne()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error shows its text and does not refresh when nothing is owed', async () => {
    h.review.mockResolvedValue({ error: 'Already decided' })
    await reviewOne()
    expect(await screen.findByText(/Already decided/)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error shows its text AND refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.review.mockResolvedValue({ error: 'Already decided' })
    await reviewOne()
    expect(await screen.findByText(/Already decided/)).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a stale answer shows its text, closes the dialog and refreshes once even though nothing was owed', async () => {
    h.review.mockResolvedValue({ error: 'Someone else already reviewed this item — showing its current status.', stale: true })
    await reviewOne()
    expect(await screen.findByText(/Someone else already reviewed this item/)).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'confirm' })).toBeNull()
  })
})

describe('AllStreamsDashboard bulk review', () => {
  it('ok: refreshes once through the probe', async () => {
    h.bulk.mockResolvedValue({})
    await reviewSelected()
    await expectRefreshed(h.refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
    expect(h.bulk).toHaveBeenCalledWith(['e1'], 'approved', 'a note')
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    h.bulk.mockResolvedValue({})
    await reviewSelected()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error shows its text and does not refresh when nothing is owed', async () => {
    h.bulk.mockResolvedValue({ error: 'Locked period' })
    await reviewSelected()
    expect(await screen.findByText(/Locked period/)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it('a returned error shows its text AND refreshes once when an earlier rejected attempt left a refresh owed', async () => {
    await leaveARefreshOwed()
    h.bulk.mockResolvedValue({ error: 'Locked period' })
    await reviewSelected()
    expect(await screen.findByText(/Locked period/)).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a stale answer shows its text and refreshes once even though nothing was owed', async () => {
    h.bulk.mockResolvedValue({ error: '1 row(s) are no longer pending — the list has been updated; check the selection and try again.', stale: true })
    await reviewSelected()
    expect(await screen.findByText(/no longer pending/)).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('after a stale refusal the answer drops exactly the ids it names, so the retry sends only the rest', async () => {
    h.bulk.mockResolvedValueOnce({ error: '1 row(s) are no longer pending — the list has been updated; check the selection and try again.', stale: true, staleIds: ['e1'] })
    mount([ROW, ROW2])
    for (const box of screen.getAllByLabelText(/^Select extensions/)) fireEvent.click(box)
    expect(screen.getByText('selected').parentElement?.textContent).toContain('2 selected')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))
    expect(await screen.findByText(/no longer pending/)).toBeTruthy()
    expect(h.bulk).toHaveBeenLastCalledWith(['e1', 'e2'], 'approved', 'a note')
    await expectRefreshed(h.refresh, 1)
    await waitFor(() => expect(screen.getByText('selected').parentElement?.textContent).toContain('1 selected'))
    // Retry: only the row still pending is sent.
    h.bulk.mockResolvedValueOnce({})
    fireEvent.click(screen.getByRole('button', { name: 'confirm' }))
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(2))
    expect(h.bulk).toHaveBeenLastCalledWith(['e2'], 'approved', 'a note')
  })

  it('a selected row that is not on the visible page survives a stale refusal and the repaint, and the retry still sends it', async () => {
    h.bulk.mockResolvedValueOnce({ error: 'gone', stale: true, staleIds: ['e1'] })
    const { rerender } = mount([ROW, ROW2])
    for (const box of screen.getAllByLabelText(/^Select extensions/)) fireEvent.click(box)
    // The user pages on: e2 is still selected but no longer in the visible slice.
    rerender(dashboard([ROW]))
    expect(screen.getByText('selected').parentElement?.textContent).toContain('2 selected')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))
    expect(await screen.findByText(/gone/)).toBeTruthy()
    expect(h.bulk).toHaveBeenLastCalledWith(['e1', 'e2'], 'approved', 'a note')
    await expectRefreshed(h.refresh, 1)
    // The repaint lands showing neither e1 nor e2: e2 is still pending, so it stays selected.
    rerender(dashboard([]))
    await waitFor(() => expect(screen.getByText('selected').parentElement?.textContent).toContain('1 selected'))
    h.bulk.mockResolvedValueOnce({})
    fireEvent.click(screen.getByRole('button', { name: 'confirm' }))
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(2))
    expect(h.bulk).toHaveBeenLastCalledWith(['e2'], 'approved', 'a note')
  })

  it('when every selected row is named stale the bar and dialog go away', async () => {
    h.bulk.mockResolvedValueOnce({ error: 'gone', stale: true, staleIds: ['e1'] })
    mount([ROW])
    fireEvent.click(screen.getByLabelText(/^Select extensions/))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))
    expect(await screen.findByText(/gone/)).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
    await waitFor(() => expect(screen.queryByText('selected')).toBeNull())
    expect(screen.queryByRole('button', { name: 'confirm' })).toBeNull()
  })

  it('a refresh that is not owed (plain error) leaves the selection alone when the list changes later', async () => {
    h.bulk.mockResolvedValueOnce({ error: 'Locked period' })
    const { rerender } = mount([ROW, ROW2])
    for (const box of screen.getAllByLabelText(/^Select extensions/)) fireEvent.click(box)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))
    expect(await screen.findByText(/Locked period/)).toBeTruthy()
    rerender(dashboard([ROW2]))
    expect(screen.getByText('selected').parentElement?.textContent).toContain('2 selected')
  })
})
