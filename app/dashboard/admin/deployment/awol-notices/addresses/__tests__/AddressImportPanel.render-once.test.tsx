import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// commitAddressImport no longer revalidatePath: handleCommit is the one repaint. A returned
// { error } (rate limit, gate, parse) precedes every write -> x0. Per-row failures arrive inside
// { ok: true, failed } -> success x1. A rejection can follow committed batches -> message +
// breadcrumb + x1, and the file/preview stay so the import can be retried.
const { preview, commit, refresh, breadcrumb, toastMock } = vi.hoisted(() => ({
  preview: vi.fn(),
  commit: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  toastMock: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ previewAddressImport: preview, commitAddressImport: commit }))

import AddressImportPanel from '../AddressImportPanel'

const MSG = 'Import failed — check your connection and try again. Some addresses may already be updated.'
const PREVIEW = {
  matched: [{
    employeeId: 'e1', fullName: 'Juan Dela Cruz', guardCode: 'G1', matchedBy: 'guard_code', duplicate: false,
    stillNotMailable: false, noChange: false, changes: { address_city: { from: null, to: 'Manila' } }, patch: {},
  }],
  unmatched: [], ambiguous: [], invalid: [],
}
const commitBtn = () => screen.getByRole('button', { name: /^Commit 1 change/ })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.resetAllMocks()
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
})
afterEach(() => { cleanup(); resetSafeRefresh() })

async function toPreview() {
  preview.mockResolvedValue({ ok: true, result: PREVIEW })
  const { container } = render(<AddressImportPanel canEdit />)
  const file = new File(['x'], 'addr.csv', { type: 'text/csv' })
  Object.defineProperty(file, 'text', { value: async () => 'csv-text' })
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
  await screen.findByText('Will update 1 guard')
  await waitFor(() => expect(commitBtn()).toBeEnabled())
}
async function clickCommit() {
  fireEvent.click(commitBtn())
  await waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
  expect(commit).toHaveBeenCalledWith('csv-text')
}

describe('AddressImportPanel.handleCommit — one render per click', () => {
  it('success: toast, preview cleared, refresh x1', async () => {
    await toPreview()
    commit.mockResolvedValue({ ok: true, applied: 1, skippedNoChange: 0, unresolved: 0, failed: [] })
    await clickCommit()
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Import finished: 1 updated.'))
    await waitFor(() => expect(screen.queryByText('Will update 1 guard')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('partial (ok:true with failed rows): warning toast, refresh x1', async () => {
    await toPreview()
    commit.mockResolvedValue({ ok: true, applied: 0, skippedNoChange: 0, unresolved: 0, failed: [{ key: 'G1', error: 'Could not update the address.' }] })
    await clickCommit()
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledWith('Import finished: 0 updated, 1 failed.'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } (precedes every write): message, preview kept, refresh x0, control re-enabled', async () => {
    await toPreview()
    commit.mockResolvedValue({ error: 'Too many rows' })
    await clickCommit()
    await screen.findByText('Too many rows')
    await waitFor(() => expect(commitBtn()).toBeEnabled())
    expect(screen.getByText('Will update 1 guard')).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, preview kept, refresh x1, control re-enabled', async () => {
    await toPreview()
    commit.mockRejectedValue(new Error('socket hang up'))
    await clickCommit()
    await screen.findByText(MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'awol-addresses:commit')
    await waitFor(() => expect(commitBtn()).toBeEnabled())
    expect(screen.getByText('Will update 1 guard')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable: no refresh, the connection toast is shown, the failure text and preview stay', async () => {
    await toPreview()
    ping.setReachable(false)
    commit.mockRejectedValue(new Error('socket hang up'))
    await clickCommit()
    await screen.findByText(MSG)
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeTruthy()
    expect(screen.getByText('Will update 1 guard')).toBeTruthy()
    await waitFor(() => expect(commitBtn()).toBeEnabled())
  })

  it('a retry after a rejection clears the stale message', async () => {
    await toPreview()
    commit.mockRejectedValueOnce(new Error('boom'))
    await clickCommit()
    await screen.findByText(MSG)
    await waitFor(() => expect(commitBtn()).toBeEnabled())
    commit.mockResolvedValue({ ok: true, applied: 1, skippedNoChange: 0, unresolved: 0, failed: [] })
    fireEvent.click(commitBtn())
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(MSG)).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(2) // one per click
  })
})
