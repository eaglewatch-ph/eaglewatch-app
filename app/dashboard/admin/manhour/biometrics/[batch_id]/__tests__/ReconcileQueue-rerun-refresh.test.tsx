import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

// rerunReconciliation no longer revalidatePath — ReconcileQueue's router.refresh() is the
// ONLY repaint. A re-run can write (bulk insert, per-row updates, obsolete sweep) and THEN
// throw, so the action returns { ok:false } — or the client call rejects — after partial
// writes: both must repaint. A skipped run (kill switch, not DAR-enabled…) wrote nothing:
// no refresh. Exactly one refresh per click. The rejection repaint goes through useSafeRefresh (probe first); a skipped run owes a refresh only
// when an earlier rejected call left one owed.
const { rerun, refresh, push } = vi.hoisted(() => ({ rerun: vi.fn(), refresh: vi.fn(), push: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('next/link', () => ({ default: (p: { href: string; children: React.ReactNode }) => <a href={p.href}>{p.children}</a> }))
vi.mock('../actions', () => ({
  resolveBioViolation: vi.fn(),
  bulkAcknowledgeClean: vi.fn(),
  publishViolations: vi.fn(),
  rerunReconciliation: rerun,
}))
vi.mock('../export-action', () => ({ exportCrosscheckXlsx: vi.fn(), exportCrosscheckPdf: vi.fn() }))
vi.mock('../CrosscheckDrilldown', () => ({ CrosscheckDrilldown: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import ReconcileQueue from '../ReconcileQueue'

const batch = {
  id: 'batch-1', detachment_id: null, period_start: '2026-09-01', period_end: '2026-09-15', status: 'ready' as const,
  row_count: 10, dedup_event_count: 8, violation_count: 0, unmapped_count: 0, detachments: { name: 'Site A' },
}

function renderQueue() {
  return render(<ReconcileQueue batch={batch} violations={[]} unmapped={[]} canEdit nowMs={Date.parse('2026-09-16T00:00:00Z')} />)
}
const clickRerun = () => fireEvent.click(screen.getByRole('button', { name: 'Re-run reconciliation' }))
// Wait for the transition to settle (button re-enabled) before asserting a count.
const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Re-run reconciliation' })).toBeEnabled())

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ReconcileQueue — re-run reconciliation refresh', () => {
  it('ran → message + refresh ×1', async () => {
    rerun.mockResolvedValue({ ok: true, data: { inserted: 2, updated: 1, obsoleted: 0 } })
    renderQueue()
    clickRerun()
    await waitFor(() => expect(screen.getByText('Re-run: +2 new, 1 updated, 0 auto-resolved')).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('{ ok:false } after a partial write → error shown + refresh ×1', async () => {
    rerun.mockResolvedValue({ ok: false, error: 'insert failed halfway' })
    renderQueue()
    clickRerun()
    await waitFor(() => expect(screen.getByText('insert failed halfway')).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects → error shown + refresh ×1', async () => {
    rerun.mockRejectedValue(new Error('network drop'))
    renderQueue()
    clickRerun()
    await waitFor(() => expect(screen.getByText(/Re-run failed — check your connection and try again\. Some changes may already be applied\./)).toBeTruthy())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects with the server unreachable → fixed text stays, connection toast shown, no refresh', async () => {
    ping.setReachable(false)
    rerun.mockRejectedValue(new Error('network drop'))
    renderQueue()
    clickRerun()
    await waitFor(() => expect(screen.getByText(/Re-run failed — check your connection and try again\./)).toBeTruthy())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Re-run failed — check your connection and try again\./)).toBeTruthy()
  })

  it('a skipped run after a rejected one (refresh owed) still refreshes once the server answers', async () => {
    ping.setReachable(false)
    rerun.mockRejectedValueOnce(new Error('network drop'))
    renderQueue()
    clickRerun()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    rerun.mockResolvedValueOnce({ ok: true, data: { inserted: 0, updated: 0, obsoleted: 0, skipped: 'kill_switch' } })
    clickRerun()
    await waitFor(() => expect(screen.getByText(/Skipped: Crosscheck is disabled/)).toBeTruthy())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('skipped (no write) → skipped message, refresh ×0', async () => {
    rerun.mockResolvedValue({ ok: true, data: { inserted: 0, updated: 0, obsoleted: 0, skipped: 'kill_switch' } })
    renderQueue()
    clickRerun()
    await waitFor(() => expect(screen.getByText(/Skipped: Crosscheck is disabled/)).toBeTruthy())
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
