import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

// revertIdofImport no longer revalidatePath: onRevert is the one repaint. The revert deletes
// created entries in 50-row chunks, then un-enriches one by one, and returns { error } at the
// first failure after earlier chunks were deleted (W): refresh x1 on a returned failure too, or
// the run still looks fully revertible. A rejection can follow any amount of revert: x1.
const { revert, refresh, breadcrumb } = vi.hoisted(() => ({
  revert: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ revertIdofImport: revert }))

import RunsPanel from '../RunsPanel'
import type { ImportRunRow } from '@/lib/idof-import/runs-history'

const MSG = 'Undo failed — check your connection and try again. Some rows may already be undone.'

const run: ImportRunRow = {
  id: 'run-9',
  createdAt: '2026-10-01T00:00:00.000Z',
  createdByName: 'Ian',
  fileName: 'history.csv',
  status: 'committed',
  counts: { created: 4, enrichedApplied: 2, skipped: 0 },
  errorText: null,
  revertable: true,
}

let ping: ReturnType<typeof stubPing>
// the rejection repaint probes /api/public/ping first: the server answers unless a test flips it
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const confirmBtn = () => screen.getByRole('button', { name: 'Undo 4 creates + 2 enrichments' })
async function clickUndo() {
  render(<RunsPanel runs={[run]} />)
  fireEvent.click(screen.getByRole('button', { name: 'Undo…' }))
  fireEvent.click(confirmBtn())
  await waitFor(() => expect(revert).toHaveBeenCalledTimes(1))
  expect(revert).toHaveBeenCalledWith('run-9')
}
const notUndoing = () => waitFor(() => expect(screen.queryByText('Undoing…')).toBeNull())

describe('RunsPanel onRevert — one render per click', () => {
  it('success: confirm closed, refresh x1', async () => {
    revert.mockResolvedValue({ ok: true, deleted: 4, cleared: 2 })
    await clickUndo()
    await notUndoing()
    await screen.findByRole('button', { name: 'Undo…' })
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } after earlier chunks were deleted (W): error shown, confirm stays open, refresh x1', async () => {
    revert.mockResolvedValue({ error: 'update failed on chunk 2' })
    await clickUndo()
    await screen.findByText('update failed on chunk 2')
    await notUndoing()
    expect(confirmBtn()).toBeEnabled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects: PR B message (no raw text), breadcrumb, confirm stays open, refresh x1', async () => {
    revert.mockRejectedValue(new Error('socket hang up'))
    await clickUndo()
    await screen.findByText(MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'idof-import:revert')
    await notUndoing()
    expect(confirmBtn()).toBeEnabled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays, confirm stays open', async () => {
    ping.setReachable(false)
    revert.mockRejectedValue(new Error('socket hang up'))
    await clickUndo()
    await screen.findByText(MSG)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await notUndoing()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeTruthy()
    expect(confirmBtn()).toBeEnabled()
  })

  it('returned { error, statusUpdateFailed }: error kept, confirm closed, Undo hidden for the run, refresh x1', async () => {
    revert.mockResolvedValue({ error: 'could not mark', statusUpdateFailed: true })
    await clickUndo()
    await screen.findByText('could not mark')
    await notUndoing()
    expect(screen.getByText('Revert incomplete. Do not undo again.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo…' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('RunsPanel onRevert: an ok result repaints through the reachability probe', () => {
  it('success with the server unreachable: confirm closed, no refresh, the connection toast is shown', async () => {
    ping.setReachable(false)
    revert.mockResolvedValue({ ok: true, deleted: 4, cleared: 2 })
    await clickUndo()
    await notUndoing()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })
})
