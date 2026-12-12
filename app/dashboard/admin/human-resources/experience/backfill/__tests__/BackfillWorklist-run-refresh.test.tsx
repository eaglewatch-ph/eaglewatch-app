// The backfill actions no longer revalidatePath (one render per click), and some
// error returns FOLLOW a committed write (undo cleared the date but the ledger
// delete failed; the ledger was written but the episode UPDATE failed). So run()
// must router.refresh() after EVERY settled attempt — success, returned error and
// rejection — exactly once per click.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))

const actions = vi.hoisted(() => ({
  datePriorStint: vi.fn(), undoDatePriorStint: vi.fn(), skipPriorStint: vi.fn(), unskipPriorStint: vi.fn(),
  dateUndatedExitStart: vi.fn(), undoDateUndatedExitStart: vi.fn(),
}))
vi.mock('../actions', () => actions)
vi.mock('../ImportPanel', () => ({ ImportPanel: () => null }))

import { BackfillWorklistClient } from '../BackfillWorklistClient'
import type { BackfillRow, KindCounts } from '../data'

const counts: KindCounts = { pending: 1, dated: 0, skipped: 0, recoveredYears: 0 }

const base: BackfillRow = {
  kind: 'prior_stint', episodeId: 'ep-1', employeeId: 'emp-1', name: 'Old Guard', currentCode: 'G-NEW',
  priorCode: 'G-OLD', currentStintStart: '2024-01-01', detachment: null, status: 'active', tab: 'pending',
  start: null, end: null, years: null, skipNote: null, skippedAt: null,
  exitDate: null, exitReason: null, exitDateIsPlaceholder: false,
}
const markerRow: BackfillRow = { ...base }
const datedExitRow: BackfillRow = {
  ...base, kind: 'undated_exit', episodeId: 'ep-2', employeeId: 'emp-2', name: 'Exit Guard', priorCode: null,
  tab: 'dated', start: '2020-01-01', end: '2022-01-01', exitDate: '2022-01-01', exitReason: 'resigned',
}
const pendingExitRow: BackfillRow = { ...datedExitRow, episodeId: 'ep-3', employeeId: 'emp-3', name: 'Pending Exit', tab: 'pending', start: null }

function renderList() {
  render(
    <RefreshGate><BackfillWorklistClient
      canEdit
      today="2026-10-02"
      rows={[markerRow, datedExitRow, pendingExitRow]}
      priorStint={counts}
      undatedExit={counts}
      initialKind="prior_stint"
    /></RefreshGate>,
  )
}

// A click inside a transition leaves its button disabled until the transition
// settles, which can trail the error text under load; a second click before then
// is ignored. Wait for the button to re-enable first.
async function enabled(name: RegExp | string) {
  const btn = screen.getByRole('button', { name }) as HTMLButtonElement
  await waitFor(() => expect(btn.disabled).toBe(false))
  return btn
}

function fillMarker() {
  fireEvent.change(screen.getByLabelText('Prior stint start date'), { target: { value: '2018-06-27' } })
  fireEvent.change(screen.getByLabelText('Prior stint end date'), { target: { value: '2023-12-28' } })
}

function openDatedExits() {
  fireEvent.click(screen.getByRole('button', { name: /Undated exits/ }))
  fireEvent.click(screen.getByRole('button', { name: /^dated/ }))
}

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  ping = stubPing()
  vi.clearAllMocks()
  refresh.mockReset()
  for (const f of Object.values(actions)) f.mockReset()
})

// A second Save on a row the refreshed worklist has not yet dropped would write against the stale row: the row stays locked until the refreshed
// rows land, which holds only when the repaint runs inside the row's own transition (an ok and a rejected call both repaint).
describe('BackfillWorklistClient row keeps its controls locked until the refreshed rows land', () => {
  it.each(['ok', 'rejects'])('%s', async (kind) => {
    if (kind === 'ok') actions.datePriorStint.mockResolvedValueOnce({ ok: true })
    else actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    const gate = holdNextRefresh(refresh)
    renderList()
    fillMarker()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await gate.started()
    expect(actions.datePriorStint).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await gate.release()
    await enabled('Save')
  })
})

describe('BackfillWorklistClient run() — repaints after every settled attempt', () => {
  it('refreshes once when the action succeeds', async () => {
    actions.datePriorStint.mockResolvedValueOnce({ ok: true })
    renderList()
    fillMarker()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(actions.datePriorStint).toHaveBeenCalledTimes(1)
  })

  it('shows the error AND refreshes once when the action returns an error after a write (undo)', async () => {
    actions.undoDateUndatedExitStart.mockResolvedValueOnce({
      ok: false, error: 'Start date cleared, but the Dated-tab record could not be removed — retry to finish.',
    })
    renderList()
    openDatedExits()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByText(/Start date cleared, but the Dated-tab record/)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('shows the error AND refreshes once when dateUndatedExitStart returns an error (ledger written first)', async () => {
    actions.dateUndatedExitStart.mockResolvedValueOnce({ ok: false, error: 'Row changed — refresh and retry' })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: /Undated exits/ }))
    fireEvent.change(screen.getByLabelText('Stint start date'), { target: { value: '2020-01-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Row changed — refresh and retry')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('shows an error AND refreshes once when the action rejects', async () => {
    actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    renderList()
    fillMarker()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(/Something went wrong — the list below is refreshed; check the row before retrying\./)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('refreshes once per click across a rejection followed by a retry that succeeds', async () => {
    actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    renderList()
    fillMarker()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(/Something went wrong/)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    actions.datePriorStint.mockResolvedValueOnce({ ok: true })
    fireEvent.click(await enabled('Save'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(/Something went wrong/)).toBeNull()
  })
})

describe('BackfillWorklistClient run() — the server is unreachable when the action rejects', () => {
  it('no refresh, the connection toast shows, the error text stays and the row unlocks', async () => {
    ping.setReachable(false)
    actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    renderList()
    fillMarker()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(/Something went wrong/)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await enabled('Save')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Something went wrong/)).toBeTruthy()
  })
})
