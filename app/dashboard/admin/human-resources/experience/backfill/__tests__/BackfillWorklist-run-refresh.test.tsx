// The backfill actions no longer revalidatePath (one render per click), and some
// error returns FOLLOW a committed write (undo cleared the date but the ledger
// delete failed; the ledger was written but the episode UPDATE failed). So run()
// must router.refresh() after EVERY settled attempt — success, returned error and
// rejection — exactly once per click.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ComponentProps } from 'react'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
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
// jsdom has no CSS, so ResponsiveTable would render a phone card AND a table row for every row (every button twice). Pin it to the table view.
vi.mock('@/components/cards/responsive-table', async () => {
  const actual = await vi.importActual<typeof import('@/components/cards/responsive-table')>('@/components/cards/responsive-table')
  const Actual = actual.default
  return { ...actual, default: (props: ComponentProps<typeof Actual>) => <Actual {...props} view="table" /> }
})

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

function renderList(extra: BackfillRow[] = []) {
  render(
    <RefreshGate><BackfillWorklistClient
      canEdit
      today="2026-10-02"
      rows={[markerRow, datedExitRow, pendingExitRow, ...extra]}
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

// The row's one main action opens the date form in a box; Save lives inside it.
const dateBox = () => screen.findByRole('dialog')
async function openDates(who: string) {
  fireEvent.click(screen.getByRole('button', { name: `Enter dates for ${who}` }))
  return dateBox()
}
const saveBtn = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' })

async function fillMarker() {
  const box = await openDates('Old Guard')
  fireEvent.change(within(box).getByLabelText('Start date'), { target: { value: '2018-06-27' } })
  fireEvent.change(within(box).getByLabelText('End date'), { target: { value: '2023-12-28' } })
}

// A row's Skip / Undo dates live in its "Action ···" menu.
const rowMenuTrigger = (name: string) => screen.getByRole('button', { name: `Action ··· for ${name}` })
async function pickMenuItem(trigger: HTMLElement, item: string) {
  const user = userEvent.setup()
  await user.click(trigger)
  await user.click(await screen.findByRole('menuitem', { name: item }))
}

function openDatedExits() {
  fireEvent.click(screen.getByRole('button', { name: /Exits with no start date/ }))
  fireEvent.click(screen.getByRole('button', { name: /^Dated/ }))
}

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  ping = stubPing()
  vi.clearAllMocks()
  refresh.mockReset()
  for (const f of Object.values(actions)) f.mockReset()
})

// A second Save on a row the refreshed worklist has not yet dropped would write against the stale row: the box stays locked until the refreshed
// rows land, which holds only when the repaint runs inside the same transition (an ok and a rejected call both repaint).
describe('BackfillWorklistClient row keeps its controls locked until the refreshed rows land', () => {
  it.each(['ok', 'rejects'])('%s', async (kind) => {
    if (kind === 'ok') actions.datePriorStint.mockResolvedValueOnce({ ok: true })
    else actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    const gate = holdNextRefresh(refresh)
    renderList()
    await fillMarker()
    fireEvent.click(saveBtn())
    await gate.started()
    expect(actions.datePriorStint).toHaveBeenCalledTimes(1)
    expect(saveBtn()).toBeDisabled()
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    // Catches: a field changed after Save that the closing box silently drops.
    for (const label of ['Start date', 'End date', 'Note (optional)']) expect(within(screen.getByRole('dialog')).getByLabelText(label)).toBeDisabled()
    await gate.release()
    // A saved row closes its box once the refreshed rows landed; a rejected one stays open with its error and an enabled Save.
    if (kind === 'ok') await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    else await waitFor(() => expect(saveBtn()).toBeEnabled())
  })
})

describe('BackfillWorklistClient run() — repaints after every settled attempt', () => {
  it('refreshes once when the action succeeds', async () => {
    actions.datePriorStint.mockResolvedValueOnce({ ok: true })
    renderList()
    await fillMarker()
    fireEvent.click(saveBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(actions.datePriorStint).toHaveBeenCalledTimes(1)
    expect(actions.datePriorStint).toHaveBeenCalledWith('ep-1', { start: '2018-06-27', end: '2023-12-28', note: undefined })
  })

  it('shows the error AND refreshes once when the action returns an error after a write (undo)', async () => {
    actions.undoDateUndatedExitStart.mockResolvedValueOnce({
      ok: false, error: 'Start date cleared, but the Dated-tab record could not be removed — retry to finish.',
    })
    renderList()
    openDatedExits()
    await pickMenuItem(rowMenuTrigger('Exit Guard'), 'Undo dates')
    fireEvent.click(await dialogBtn('Undo dates'))
    await screen.findByText(/Start date cleared, but the Dated-tab record/)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('shows the error AND refreshes once when dateUndatedExitStart returns an error (ledger written first)', async () => {
    actions.dateUndatedExitStart.mockResolvedValueOnce({ ok: false, error: 'Row changed — refresh and retry' })
    renderList()
    fireEvent.click(screen.getByRole('button', { name: /Exits with no start date/ }))
    const box = await openDates('Pending Exit')
    fireEvent.change(within(box).getByLabelText('Start date'), { target: { value: '2020-01-01' } })
    fireEvent.click(saveBtn())
    await screen.findByText('Row changed — refresh and retry')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // The error shows inside the open box, which stays for the retry.
    expect(within(screen.getByRole('dialog')).getByText('Row changed — refresh and retry')).toBeTruthy()
  })

  it('shows an error AND refreshes once when the action rejects', async () => {
    actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    renderList()
    await fillMarker()
    fireEvent.click(saveBtn())
    await screen.findByText(/Something went wrong — the list below is refreshed; check the row before retrying\./)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('refreshes once per click across a rejection followed by a retry that succeeds', async () => {
    actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    renderList()
    await fillMarker()
    fireEvent.click(saveBtn())
    await screen.findByText(/Something went wrong/)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    actions.datePriorStint.mockResolvedValueOnce({ ok: true })
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    fireEvent.click(saveBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(/Something went wrong/)).toBeNull())
  })

  it('a start date the checks refuse shows the reason in the box and writes nothing', async () => {
    renderList()
    const box = await openDates('Old Guard')
    fireEvent.change(within(box).getByLabelText('Start date'), { target: { value: '2023-12-28' } })
    fireEvent.change(within(box).getByLabelText('End date'), { target: { value: '2018-06-27' } })
    fireEvent.click(saveBtn())
    await within(screen.getByRole('dialog')).findByRole('alert')
    expect(actions.datePriorStint).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// Catches: the box telling HR a guard "left on" a bulk-close placeholder date (the real exit date is unknown), or printing "Invalid Date" for no date.
describe('BackfillWorklistClient Enter dates — what the box says about the exit date', () => {
  const placeholderRow: BackfillRow = { ...pendingExitRow, episodeId: 'ep-4', employeeId: 'emp-4', name: 'Placeholder Exit', exitDateIsPlaceholder: true }
  const noDateRow: BackfillRow = { ...pendingExitRow, episodeId: 'ep-5', employeeId: 'emp-5', name: 'No Date Exit', exitDate: null }

  it.each([
    ['a real date', 'Pending Exit', /They left on/, /Their real exit date is unknown/],
    ['a placeholder date', 'Placeholder Exit', /Their real exit date is unknown/, /They left on/],
    ['no date', 'No Date Exit', /There is no exit date on record for this row, so it can't be dated here\. Date it from the guard's profile timeline/, /Invalid Date|They left on/],
  ])('%s', async (_n, who, shown, hidden) => {
    renderList([placeholderRow, noDateRow])
    fireEvent.click(screen.getByRole('button', { name: /Exits with no start date/ }))
    const box = await openDates(who)
    expect(within(box).getByText(shown)).toBeTruthy()
    expect(within(box).queryByText(hidden)).toBeNull()
  })

  // Catches: a form that can never be saved (validateExitStartDate refuses every exit with no exit date) being offered to HR.
  it('no date: the box has no Start date, Note or Save, only Close', async () => {
    renderList([noDateRow])
    fireEvent.click(screen.getByRole('button', { name: /Exits with no start date/ }))
    const box = await openDates('No Date Exit')
    expect(within(box).queryByLabelText('Start date')).toBeNull()
    expect(within(box).queryByLabelText('Note (optional)')).toBeNull()
    expect(within(box).queryByRole('button', { name: 'Save' })).toBeNull()
    // The footer's button: the dialog's X is also named "Close".
    const footer = box.querySelector<HTMLElement>('[data-slot="dialog-footer"]')!
    fireEvent.click(within(footer).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('BackfillWorklistClient run() — the server is unreachable when the action rejects', () => {
  it('no refresh, the connection toast shows, the error text stays and the row unlocks', async () => {
    ping.setReachable(false)
    actions.datePriorStint.mockRejectedValueOnce(new Error('network'))
    renderList()
    await fillMarker()
    fireEvent.click(saveBtn())
    await screen.findByText(/Something went wrong/)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Something went wrong/)).toBeTruthy()
  })
})

// Catches: one click on "Undo dates" erasing the dates HR typed (and, for an exit, blanking the stint start) with no question asked.
describe('BackfillWorklistClient Undo dates — asks first, in the red box', () => {
  it('opens the red box; the action runs only after Undo dates is confirmed', async () => {
    actions.undoDateUndatedExitStart.mockResolvedValueOnce({ ok: true })
    renderList()
    openDatedExits()
    await pickMenuItem(rowMenuTrigger('Exit Guard'), 'Undo dates')
    const box = await dialog()
    expect(within(box).getByText(/The dates you entered are removed and the row goes back to Pending/)).toBeTruthy()
    expect(await dialogBtn('Undo dates')).toHaveAttribute('data-variant', 'destructive')
    expect(actions.undoDateUndatedExitStart).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Undo dates'))
    await waitFor(() => expect(actions.undoDateUndatedExitStart).toHaveBeenCalledWith('ep-2'))
    expect(actions.undoDateUndatedExitStart).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Cancel: nothing is called, no refresh', async () => {
    renderList()
    openDatedExits()
    await pickMenuItem(rowMenuTrigger('Exit Guard'), 'Undo dates')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(actions.undoDateUndatedExitStart).not.toHaveBeenCalled()
    expect(actions.undoDatePriorStint).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// Catches: a one-click skip with no reason, or a skip that drops the note the person typed.
describe('BackfillWorklistClient Skip — asks for the reason first', () => {
  it('runs only after the box\'s Skip, with the typed note', async () => {
    actions.skipPriorStint.mockResolvedValueOnce({ ok: true })
    renderList()
    await pickMenuItem(rowMenuTrigger('Old Guard'), 'Skip')
    const box = await dialog()
    expect(actions.skipPriorStint).not.toHaveBeenCalled()
    fireEvent.change(within(box).getByLabelText('Skip note'), { target: { value: '201 file missing' } })
    fireEvent.click(await dialogBtn('Skip'))
    await waitFor(() => expect(actions.skipPriorStint).toHaveBeenCalledWith('ep-1', '201 file missing'))
    expect(actions.skipPriorStint).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Cancel: nothing is called', async () => {
    renderList()
    await pickMenuItem(rowMenuTrigger('Old Guard'), 'Skip')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(actions.skipPriorStint).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
