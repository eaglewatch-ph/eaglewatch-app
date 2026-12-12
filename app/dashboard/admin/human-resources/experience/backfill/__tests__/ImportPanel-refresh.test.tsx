// ImportPanel runs bulkDatePriorEmployments in 500-row batches and the action no
// longer revalidatePath()s, so the panel must router.refresh() exactly ONCE after
// its loop — on a clean finish, on a returned error, and when a later batch
// REJECTS after earlier batches have already committed rows.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))

const actions = vi.hoisted(() => ({
  previewPriorEmploymentImport: vi.fn(), bulkDatePriorEmployments: vi.fn(),
}))
vi.mock('../actions', () => actions)

import { ImportPanel } from '../ImportPanel'
import type { ImportPreviewRow, ImportResultRow } from '../actions'

const BATCH = 500
const TOTAL = BATCH + 1

// Preview and the import re-render parse and paint 501 rows, which blows testing-library's 1s
// default under a loaded full-suite run (load avg 68: all three cases timed out on the first
// findBy). Generous waits only change HOW LONG we wait, not what is asserted; the 30s test
// timeout keeps the sum of those waits from tripping vitest's own 5s default.
const SLOW = { timeout: 10_000 }
const TEST_TIMEOUT = 30_000

const previewRows: ImportPreviewRow[] = Array.from({ length: TOTAL }, (_, i) => ({
  line: i + 1, code: `C${i + 1}`, start: '2018-06-27', end: '2023-12-28', exitReason: null, note: null,
  verdict: 'ready', message: null, episodeId: `ep-${i + 1}`, employeeName: `Guard ${i + 1}`,
}))
const okRows = (n: number): ImportResultRow[] => Array.from({ length: n }, (_, i) => ({ code: `C${i + 1}`, ok: true, error: null }))

async function previewAndImport() {
  render(<RefreshGate><ImportPanel /></RefreshGate>)
  fireEvent.change(screen.getByPlaceholderText(/10304,2018-06-27/), { target: { value: 'C1,2018-06-27,2023-12-28' } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  const importBtn = await screen.findByRole('button', { name: `Import ${TOTAL} ready rows` }, SLOW)
  fireEvent.click(importBtn)
}

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  ping = stubPing()
  vi.clearAllMocks()
  refresh.mockReset()
  actions.previewPriorEmploymentImport.mockReset()
  actions.bulkDatePriorEmployments.mockReset()
  actions.previewPriorEmploymentImport.mockResolvedValue({ ok: true, preview: previewRows })
})

// A second Preview / Import while the refreshed rows are in flight would work from the stale worklist: the panel stays locked until they land,
// which holds only when the repaint runs inside the panel's transition (a clean finish and an interrupted import both repaint).
describe('ImportPanel keeps the panel locked until the refreshed rows land', () => {
  const lockedThenReleased = async () => {
    const gate = holdNextRefresh(refresh)
    await previewAndImport()
    await gate.started()
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled(), SLOW)
  }

  it('a clean finish', async () => {
    actions.bulkDatePriorEmployments.mockResolvedValueOnce({ ok: true, results: okRows(BATCH) }).mockResolvedValueOnce({ ok: true, results: okRows(1) })
    await lockedThenReleased()
  }, TEST_TIMEOUT)

  it('an interrupted import', async () => {
    actions.bulkDatePriorEmployments.mockResolvedValueOnce({ ok: true, results: okRows(BATCH) }).mockRejectedValueOnce(new Error('network'))
    await lockedThenReleased()
  }, TEST_TIMEOUT)
})

describe('ImportPanel — one refresh after the batch loop, however it ends', () => {
  it('(a) a later batch rejects: says what is known, never claims the rest were not attempted, refreshes once', async () => {
    actions.bulkDatePriorEmployments
      .mockResolvedValueOnce({ ok: true, results: okRows(BATCH) })
      .mockRejectedValueOnce(new Error('network'))
    await previewAndImport()

    await screen.findByText(/The import was interrupted\. Rows in the interrupted batch may or may not have been saved — re-preview the file to see exactly what is left\./, undefined, SLOW)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1), SLOW)
    expect(actions.bulkDatePriorEmployments.mock.calls.map(c => c[0].length)).toEqual([BATCH, 1])
    expect(screen.getByText(`Confirmed ${BATCH} of ${TOTAL} rows before the interruption — re-preview to reconcile the rest.`)).toBeTruthy()
    expect(screen.queryByText(/the rest were not attempted/)).toBeNull()
  }, TEST_TIMEOUT)

  it('(b) both batches resolve: two calls, one refresh', async () => {
    actions.bulkDatePriorEmployments
      .mockResolvedValueOnce({ ok: true, results: okRows(BATCH) })
      .mockResolvedValueOnce({ ok: true, results: okRows(1) })
    await previewAndImport()

    await screen.findByText(`Imported ${TOTAL} of ${TOTAL} rows.`, undefined, SLOW)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1), SLOW)
    expect(actions.bulkDatePriorEmployments.mock.calls.map(c => c[0].length)).toEqual([BATCH, 1])
  }, TEST_TIMEOUT)

  it('(c) the first batch returns an error: one call, error shown, one refresh', async () => {
    actions.bulkDatePriorEmployments.mockResolvedValueOnce({ ok: false, error: 'limited' })
    await previewAndImport()

    await screen.findByText('limited', undefined, SLOW)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1), SLOW)
    expect(actions.bulkDatePriorEmployments).toHaveBeenCalledTimes(1)
  }, TEST_TIMEOUT)
})

describe('ImportPanel — the server is unreachable when a batch rejects', () => {
  it('(d) no refresh, the connection toast shows and the interrupted text stays on screen', async () => {
    ping.setReachable(false)
    actions.bulkDatePriorEmployments
      .mockResolvedValueOnce({ ok: true, results: okRows(BATCH) })
      .mockRejectedValueOnce(new Error('network'))
    await previewAndImport()

    await screen.findByText(/The import was interrupted\./, undefined, SLOW)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })), SLOW)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/The import was interrupted\./)).toBeTruthy()
  }, TEST_TIMEOUT)

  it('(f) a re-preview that succeeds runs the refresh the interrupted import owed', async () => {
    ping.setReachable(false)
    actions.bulkDatePriorEmployments
      .mockResolvedValueOnce({ ok: true, results: okRows(BATCH) })
      .mockRejectedValueOnce(new Error('network'))
    await previewAndImport()

    await screen.findByText(/The import was interrupted\./, undefined, SLOW)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })), SLOW)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('button', { name: `Import ${TOTAL} ready rows` }, SLOW)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1), SLOW)
  }, TEST_TIMEOUT)

  it('(e) a rejected preview shows fixed wording and, with the server down, only the connection toast', async () => {
    ping.setReachable(false)
    actions.previewPriorEmploymentImport.mockRejectedValueOnce(new Error('network'))
    render(<ImportPanel />)
    fireEvent.change(screen.getByPlaceholderText(/10304,2018-06-27/), { target: { value: 'C1,2018-06-27,2023-12-28' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))

    await screen.findByText('Preview failed — check your connection and try again.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// #2066: a signed-out rejection (the middleware's 401) wrote nothing: show the signed-out note and re-read nothing (a signed-out page GET
// redirects to /login). With no batch completed, the preview stays so the retry the note promises is one click, and nothing says "interrupted".
describe('ImportPanel — signed out', () => {
  it('(g) the first batch is rejected as signed out: note shown, preview kept, no interrupted line, no refresh', async () => {
    actions.bulkDatePriorEmployments.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    await previewAndImport()

    await screen.findByText(SIGNED_OUT_NOTE, undefined, SLOW)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText(/before the interruption/)).toBeNull()
    expect(screen.getByRole('button', { name: `Import ${TOTAL} ready rows` })).toBeTruthy()

    // The kept preview lets Import be clicked again without a re-preview: a successful retry must not keep the signed-out note or the partial summary.
    actions.bulkDatePriorEmployments
      .mockResolvedValueOnce({ ok: true, results: okRows(BATCH) })
      .mockResolvedValueOnce({ ok: true, results: okRows(1) })
    fireEvent.click(screen.getByRole('button', { name: `Import ${TOTAL} ready rows` }))
    await screen.findByText(`Imported ${TOTAL} of ${TOTAL} rows.`, undefined, SLOW)
    expect(screen.queryByText(SIGNED_OUT_NOTE)).toBeNull()
    expect(screen.queryByText(/before the error above/)).toBeNull()
  }, TEST_TIMEOUT)

  it('(h) a later batch is rejected as signed out: the completed batch still shows, no refresh', async () => {
    actions.bulkDatePriorEmployments
      .mockResolvedValueOnce({ ok: true, results: okRows(BATCH) })
      .mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    await previewAndImport()

    await screen.findByText(SIGNED_OUT_NOTE, undefined, SLOW)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(`Confirmed ${BATCH} of ${TOTAL} rows before the interruption — re-preview to reconcile the rest.`)).toBeTruthy()
  }, TEST_TIMEOUT)
})
