import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import FindingsClient from '../FindingsClient'
import type { FindingRow, FindingsPage } from '@/lib/post-inspections/load-findings'

// setFindingStatus / undoFindingStatus / runFindingsBackfill no longer revalidatePath. A
// REJECTED call (network drop / deploy / crash) may already have written: toast a message,
// clear busy, repaint exactly once, and leave no unhandled rejection (vitest fails the run
// on one). A returned { error } wrote nothing: toast, no repaint (pinned in FindingsClient.test).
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
vi.mock('../FindingsBulkBar', () => ({ default: () => null }))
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
const renderClient = () =>
  render(<FindingsClient page={PAGE} configs={[{ id: 'd1', name: 'Det One' }]} canEdit detachmentId="d1" period={{ start: '2026-05-01', end: '2026-05-31' }} />)
const first = (name: string) => screen.getAllByRole('button', { name })[0] as HTMLButtonElement
async function click(el: HTMLElement) {
  await act(async () => { fireEvent.click(el) })
}

let consoleErr: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  consoleErr = vi.spyOn(console, 'error')
  // clearAllMocks keeps implementations: a mockRejectedValue set by one test would otherwise
  // leak into the next. Reset each action mock so every test installs its own outcome.
  vi.clearAllMocks()
  for (const m of [setStatus, undo, backfill]) m.mockReset()
})
afterEach(() => {
  const noise = consoleErr.mock.calls.filter((c: unknown[]) => /not wrapped in act/.test(String(c[0])))
  consoleErr.mockRestore()
  expect(noise).toEqual([])
})

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('FindingsClient rejected paths', () => {
  it('status change REJECTS: toast, buttons re-enabled, refresh x1', async () => {
    setStatus.mockRejectedValue(new Error('network down'))
    renderClient()
    await click(first('Resolve'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Status change failed — check your connection and try again.'))
    await waitFor(() => expect(first('Resolve').disabled).toBe(false))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    setStatus.mockRejectedValue(new Error('network down'))
    renderClient()
    await click(first('Resolve'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Status change failed — check your connection and try again.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Undo REJECTS: toast, refresh x1 more (no unhandled rejection from the toast handler)', async () => {
    setStatus.mockResolvedValue({ ok: true })
    renderClient()
    await click(first('Resolve'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const opts = toast.success.mock.calls[0][1] as { action: { onClick: () => Promise<void> } }
    undo.mockRejectedValue(new Error('network down'))
    await act(async () => { await opts.action.onClick() })
    expect(toast.error).toHaveBeenCalledWith('Undo failed — check your connection and try again.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('Undo returns { error }: toast, no extra refresh', async () => {
    setStatus.mockResolvedValue({ ok: true })
    renderClient()
    await click(first('Resolve'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const opts = toast.success.mock.calls[0][1] as { action: { onClick: () => Promise<void> } }
    undo.mockResolvedValue({ error: 'Could not undo.' })
    await act(async () => { await opts.action.onClick() })
    expect(toast.error).toHaveBeenCalledWith('Could not undo.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('backfill REJECTS: toast, button re-enabled, refresh x1 (writes may have landed)', async () => {
    backfill.mockRejectedValue(new Error('network down'))
    renderClient()
    await click(screen.getByRole('button', { name: 'Re-scan findings' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Re-scan failed — check your connection and try again. Some findings may already be updated.'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Re-scan findings' })).toBeEnabled())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
