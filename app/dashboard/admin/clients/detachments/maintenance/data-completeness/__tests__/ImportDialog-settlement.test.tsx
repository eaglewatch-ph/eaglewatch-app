import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

// importDetachmentFields no longer revalidatePath: ImportDialog.handleApply is the one repaint.
// A returned { error } (gate, row cap) precedes every write -> x0. Per-row failures come back inside
// { ok: true, failed } after earlier rows landed -> success x1. A rejection can follow earlier rows'
// writes -> message + breadcrumb + x1. The parent is only told about rows the server APPLIED: a row
// reported as failed must stay visible (and keep its error in the done step).
const { parse, importRows, refresh, breadcrumb } = vi.hoisted(() => ({
  parse: vi.fn(),
  importRows: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ parseDetachmentImportAction: parse, importDetachmentFields: importRows }))

import { ImportDialog } from '../ImportDialog'

const MATCHED = [
  { id: 'det-1', name: 'Alpha', patch: { email: 'a@x.ph' } },
  { id: 'det-2', name: 'Bravo', patch: { email: 'b@x.ph' } },
  { id: 'det-3', name: 'Charlie', patch: { email: 'c@x.ph' } },
]
const ROWS = MATCHED.map(({ id, patch }) => ({ id, patch }))
const MSG = 'Import failed — check your connection and try again. Some rows may already be updated.'
const applyBtn = () => screen.getByRole('button', { name: /Apply 3 updates|Applying…/ })

let ping: ReturnType<typeof stubPing>
// the rejection repaint probes /api/public/ping first: the server answers unless a test flips it
beforeEach(() => { vi.resetAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function toPreview(onApplied = vi.fn()) {
  parse.mockResolvedValue({ ok: true, result: { matched: MATCHED, unmatched: [], ambiguous: [], invalid: [] } })
  const { container } = render(<ImportDialog onClose={vi.fn()} onApplied={onApplied} />)
  const file = new File(['x'], 'rows.csv', { type: 'text/csv' })
  Object.defineProperty(file, 'text', { value: async () => 'csv-text' })
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
  await screen.findByRole('button', { name: 'Apply 3 updates' })
  return onApplied
}
async function clickApply() {
  fireEvent.click(applyBtn())
  await waitFor(() => expect(importRows).toHaveBeenCalledTimes(1))
  expect(importRows).toHaveBeenCalledWith(ROWS)
}
const settled = () => waitFor(() => expect(screen.queryByText('Applying…')).toBeNull())

describe('ImportDialog.handleApply — one render per click', () => {
  it('all rows applied: parent told about every row, done summary, refresh x1', async () => {
    const onApplied = await toPreview()
    importRows.mockResolvedValue({ ok: true, applied: 3, failed: [] })
    await clickApply()
    await screen.findByText('Applied 3 of 3 updates successfully.')
    expect(onApplied).toHaveBeenCalledTimes(1)
    expect(onApplied).toHaveBeenCalledWith(ROWS)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('some rows failed: parent hears ONLY the applied rows, failed row listed, refresh x1', async () => {
    const onApplied = await toPreview()
    importRows.mockResolvedValue({ ok: true, applied: 2, failed: [{ id: 'det-2', error: 'row 2 exploded' }] })
    await clickApply()
    await screen.findByText('Applied 2 of 3 updates. 1 failed.')
    expect(screen.getByText('— row 2 exploded')).toBeTruthy()
    expect(onApplied).toHaveBeenCalledTimes(1)
    expect(onApplied).toHaveBeenCalledWith([ROWS[0], ROWS[2]])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('every row failed: parent hears nothing (no optimistic drop), refresh x1', async () => {
    const onApplied = await toPreview()
    importRows.mockResolvedValue({ ok: true, applied: 0, failed: ROWS.map((r) => ({ id: r.id, error: 'nope' })) })
    await clickApply()
    await screen.findByText('Applied 0 of 3 updates. 3 failed.')
    expect(onApplied).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } (precedes every write): message, parent untouched, refresh x0, retry enabled', async () => {
    const onApplied = await toPreview()
    importRows.mockResolvedValue({ error: 'Too many rows (max 1000).' })
    await clickApply()
    await screen.findByText('Too many rows (max 1000).')
    await settled()
    expect(applyBtn()).toBeEnabled()
    expect(onApplied).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, parent untouched, refresh x1, retry enabled', async () => {
    const onApplied = await toPreview()
    importRows.mockRejectedValue(new Error('socket hang up'))
    await clickApply()
    await screen.findByText(MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'data-completeness:import')
    await settled()
    expect(applyBtn()).toBeEnabled()
    expect(onApplied).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays; a returned { error } after it still repaints once (owed)', async () => {
    const onApplied = await toPreview()
    ping.setReachable(false)
    importRows.mockRejectedValueOnce(new Error('socket hang up'))
    await clickApply()
    await screen.findByText(MSG)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeTruthy()
    expect(applyBtn()).toBeEnabled()
    // the server is back; the retry comes back with a returned { error } (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    importRows.mockResolvedValueOnce({ error: 'Too many rows (max 1000).' })
    fireEvent.click(applyBtn())
    await screen.findByText('Too many rows (max 1000).')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onApplied).not.toHaveBeenCalled()
  })
})

describe('ImportDialog.handleApply: an ok result repaints through the reachability probe', () => {
  it('all rows applied with the server unreachable: the done summary shows, no refresh, the connection toast is shown', async () => {
    const onApplied = await toPreview()
    ping.setReachable(false)
    importRows.mockResolvedValue({ ok: true, applied: 3, failed: [] })
    await clickApply()
    await screen.findByText('Applied 3 of 3 updates successfully.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).toHaveBeenCalledWith(ROWS)
  })
})
