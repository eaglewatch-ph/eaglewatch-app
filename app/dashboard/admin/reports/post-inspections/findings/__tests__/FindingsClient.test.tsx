import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import FindingsClient from '../FindingsClient'
import type { FindingRow, FindingsPage } from '@/lib/post-inspections/load-findings'

// setFindingStatus / undoFindingStatus / runFindingsBackfill no longer
// revalidatePath — the router.refresh() in this component is the only repaint.
const { refresh, setStatus, undo, backfill, toast } = vi.hoisted(() => ({
  refresh: vi.fn(), setStatus: vi.fn(), undo: vi.fn(), backfill: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/reports/post-inspections',
}))
vi.mock('sonner', () => ({ toast }))
vi.mock('../actions', () => ({ setFindingStatus: setStatus, undoFindingStatus: undo, runFindingsBackfill: backfill }))
// The bar is replaced by a button that fires its onDone, so the parent's conversion (onDone -> the probed refresh) is what is under test.
vi.mock('../FindingsBulkBar', () => ({
  default: ({ onDone }: { onDone: () => void }) => <button type="button" onClick={onDone}>Bulk done</button>,
}))
vi.mock('../EscalateFindingModal', () => ({ default: () => null }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '#' }) }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))

window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: vi.fn(), removeListener: vi.fn(),
  addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
})) as unknown as typeof window.matchMedia

const ROW: FindingRow = {
  id: 'f1', detachmentId: 'd1', detachmentName: 'Det One', submissionId: null, kind: 'equipment', severity: 'serious',
  title: 'No radio', status: 'open', createdAt: '2026-05-01T00:00:00Z', resolutionNote: null, ias: null,
}
const PAGE: FindingsPage = { rows: [ROW], total: 1, page: 1, pageSize: 25 }
const renderClient = (detachmentId: string | null = 'd1') =>
  render(<FindingsClient page={PAGE} configs={[{ id: 'd1', name: 'Det One' }]} canEdit detachmentId={detachmentId} period={{ start: '2026-05-01', end: '2026-05-31' }} />)
const first = (name: string) => screen.getAllByRole('button', { name })[0]

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('FindingsClient — router.refresh is the only repaint', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('status change ok: refreshes once; the toast Undo refreshes once more', async () => {
    setStatus.mockResolvedValueOnce({ ok: true })
    renderClient()
    fireEvent.click(first('Resolve'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(setStatus).toHaveBeenCalledWith({ findingId: 'f1', status: 'resolved' })

    const opts = toast.success.mock.calls[0][1] as { action: { onClick: () => Promise<void> } }
    undo.mockResolvedValueOnce({ ok: true, applied: 1, skipped: [], undoItems: [] })
    await opts.action.onClick()
    expect(undo).toHaveBeenCalledWith({ items: [{ id: 'f1', prev: 'open' }], from: 'resolved' })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('status change error: toasts it and does not refresh', async () => {
    setStatus.mockResolvedValueOnce({ error: 'Could not update the finding.' })
    renderClient()
    fireEvent.click(first('Resolve'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not update the finding.'))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('backfill ok: refreshes once; error does not refresh', async () => {
    backfill.mockResolvedValueOnce({ ok: true, data: { processed: 3 } })
    renderClient()
    fireEvent.click(screen.getByRole('button', { name: 'Re-scan findings' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(backfill).toHaveBeenCalledWith({ detachmentId: 'd1', from: '2026-05-01', to: '2026-05-31' })

    refresh.mockClear()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Re-scan findings' })).toBeEnabled())
    backfill.mockResolvedValueOnce({ error: 'Could not run the findings backfill.' })
    fireEvent.click(screen.getByRole('button', { name: 'Re-scan findings' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not run the findings backfill.'))
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('FindingsClient — the bulk bar onDone repaints through the probe', () => {
  beforeEach(() => { vi.clearAllMocks() })
  const selectRowAndFinish = async () => {
    renderClient()
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select finding: No radio' })[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Bulk done' }))
  }

  it('server answers: onDone refreshes once, no connection toast', async () => {
    await selectRowAndFinish()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('server unreachable (onDone fires after a rejection, ping fails): no refresh, connection toast shown', async () => {
    ping.setReachable(false)
    await selectRowAndFinish()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
