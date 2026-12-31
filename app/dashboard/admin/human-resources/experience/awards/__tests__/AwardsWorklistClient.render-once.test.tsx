import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { ComponentProps } from 'react'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { dialogBtn, dialog } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { LOGIN_NOT_ACTIVE_BODY } from '@/lib/auth/account-gate'

// The awards actions no longer revalidatePath: every attempted run repaints exactly once from
// AwardsWorklistClient (success, returned failure — an earlier chunk or part of a failed call may
// already have landed — or a rejected call), never once per chunk. A rejection keeps the
// "(N of M already completed)" progress that runBatched tracks.
const { prepared, awarded, skipped, bulkRevert, revert, refresh, breadcrumb, pinnedView } = vi.hoisted(() => ({
  pinnedView: { current: 'table' as 'table' | 'cards' },
  prepared: vi.fn(),
  awarded: vi.fn(),
  skipped: vi.fn(),
  bulkRevert: vi.fn(),
  revert: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({
  markPrepared: prepared,
  markAwarded: awarded,
  markSkipped: skipped,
  revertMilestoneAwards: bulkRevert,
  revertMilestoneAward: revert,
}))
// jsdom has no CSS, so ResponsiveTable would render a phone card AND a table row for every row (the same buttons and ticks twice). Pin it to
// the table view (the phone-cards test flips `pinnedView`): the cards read the same row renderers.
vi.mock('@/components/cards/responsive-table', async () => {
  const actual = await vi.importActual<typeof import('@/components/cards/responsive-table')>('@/components/cards/responsive-table')
  const Actual = actual.default
  return { ...actual, default: (props: ComponentProps<typeof Actual>) => <Actual {...props} view={pinnedView.current} /> }
})

import { AwardsWorklistClient } from '../AwardsWorklistClient'
import { AWARDS_MAX_BATCH } from '@/lib/experience/constants'
import type { MilestoneAwardRow, MilestoneAwardStatus } from '@/lib/experience/types'

const TODAY = '2026-10-06'
const TOTAL = AWARDS_MAX_BATCH + 1
const TAB_LABEL = { pending: 'Pending', prepared: 'Prepared', awarded: 'Awarded', skipped: 'Skipped' } as const

function makeRows(n: number, status: MilestoneAwardStatus): MilestoneAwardRow[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `emp-${String(i).padStart(4, '0')}`,
    name: `Guard ${String(i).padStart(4, '0')}`,
    code: `G${i}`,
    detachment: 'Alpha',
    milestoneYears: 5,
    anniversaryDate: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
    monthKey: '2026-10',
    status,
    awardId: status === 'pending' ? null : `award-${String(i).padStart(4, '0')}`,
    prepared: null,
    awarded: null,
    skipped: null,
  }))
}

const MONTHS = (() => {
  const months = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 11 > 12 ? i - 1 : i + 11).padStart(2, '0')}`)
  months[11] = '2026-10'
  return months
})()

function renderClient(status: MilestoneAwardStatus, n = TOTAL) {
  return render(<RefreshGate><AwardsWorklistClient today={TODAY} months={MONTHS} rows={makeRows(n, status)} /></RefreshGate>)
}

async function openTab(status: MilestoneAwardStatus, n = TOTAL) {
  if (status !== 'pending') {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${TAB_LABEL[status]} \\(${n}\\)`) }))
  }
  await screen.findByLabelText(`Select all ${n} ${status} awards in this filter`)
}

async function selectAll(status: MilestoneAwardStatus) {
  await openTab(status)
  fireEvent.click(screen.getByLabelText(`Select all ${TOTAL} ${status} awards in this filter`))
  await screen.findByText(`${TOTAL} selected`)
}

// The bulk bar: the "N selected" status and the controls beside it. Bulk controls are queried
// inside it, not across the document — a whole-document getByRole recomputes visibility and the
// accessible name of every row's buttons, and inside a waitFor it does that on every poll, which
// is what timed these tests out on a loaded machine.
const bulkBar = () => screen.getByText(/^\d+ selected$/).parentElement as HTMLElement

// A row's secondary actions (Skip, Revert) and the bulk bar's live in an "Action ···" menu.
const user = () => userEvent.setup()
const rowMenuTrigger = (name: string) => screen.getByRole('button', { name: `Action ··· for ${name}` })
const bulkMenuTrigger = (count: number) => within(bulkBar()).getByRole('button', { name: `Action ··· for ${count} selected` })
async function pickMenuItem(trigger: HTMLElement, item: string) {
  await user().click(trigger)
  await user().click(await screen.findByRole('menuitem', { name: item }))
}

const sizes = (fn: ReturnType<typeof vi.fn>, pick: (call: unknown[]) => unknown[] = c => c[0] as unknown[]) =>
  fn.mock.calls.map(c => pick(c).length)

const UPDATED = 'Some rows may already be updated.'
const failMsg = (verb: string, partial: string, suffix = '') =>
  `${verb} failed — check your connection and try again. ${partial}${suffix}`
const DONE = ` (${AWARDS_MAX_BATCH} of ${TOTAL} already completed)`

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.resetAllMocks(); ping = stubPing() })
afterEach(() => { resetSafeRefresh(); vi.unstubAllGlobals(); pinnedView.current = 'table' })

type BulkCfg = {
  name: string
  status: MilestoneAwardStatus
  action: ReturnType<typeof vi.fn>
  verb: string
  partial: string
  label: string
  /** Button that fires the handler once the whole selection is chosen. */
  trigger: () => Promise<void> | void
  /** Control that must come back enabled when the run settles. */
  control: () => HTMLElement
  ok: (count: number) => unknown
  /** Pull the id/key array out of an action call. */
  pick: (call: unknown[]) => unknown[]
}

function bulkSuite(cfg: BulkCfg) {
  describe(cfg.name, () => {
    const settled = () => waitFor(() => expect(cfg.control()).toBeEnabled())
    async function run() {
      await selectAll(cfg.status)
      await cfg.trigger()
    }

    // A second bulk click while the refreshed rows are in flight would send the same rows again: the bulk controls stay locked until the
    // refreshed rows land, which holds only when the repaint runs inside the worklist's transition. Only the returned-error run is asserted:
    // a clean run clears the selection, so the bulk bar (and the control watched here) unmounts.
    it('the control stays locked until the refreshed rows land: returned error', async () => {
      cfg.action.mockResolvedValueOnce(cfg.ok(AWARDS_MAX_BATCH))
      cfg.action.mockResolvedValueOnce({ ok: false, error: 'boom' })
      const gate = holdNextRefresh(refresh)
      renderClient(cfg.status)
      await run()
      await gate.started()
      expect(cfg.control()).toBeDisabled()
      await gate.release()
      await settled()
    })

    it('(a) chunk 2 returns { ok:false }: two calls [500,1], error with the completed count, refresh x1', async () => {
      cfg.action.mockResolvedValueOnce(cfg.ok(AWARDS_MAX_BATCH)).mockResolvedValueOnce({ ok: false, error: 'boom' })
      renderClient(cfg.status)
      await run()
      await screen.findByText(`boom${DONE}`)
      await settled()
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH, 1])
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('(b) chunk 2 rejects: PR B text + completed count, no raw text, breadcrumb, refresh x1, selection cleared', async () => {
      cfg.action.mockResolvedValueOnce(cfg.ok(AWARDS_MAX_BATCH)).mockRejectedValueOnce(new Error('socket hang up'))
      renderClient(cfg.status)
      await run()
      await screen.findByText(failMsg(cfg.verb, cfg.partial, DONE))
      expect(screen.queryByText(/socket hang up/)).toBeNull()
      expect(breadcrumb).toHaveBeenCalledTimes(1)
      expect(breadcrumb).toHaveBeenCalledWith('action.rejected', `awards:${cfg.label}`)
      // #2244: chunk 1 committed, so the selection is dropped (the bulk bar, and the control `settled()` watches, is gone) and the run ends with the refresh.
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      expect(screen.queryByText(`${TOTAL} selected`)).toBeNull()
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH, 1])
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('(b2) chunk 1 rejects (nothing completed): PR B text without a count, refresh x1', async () => {
      cfg.action.mockRejectedValueOnce(new Error('socket hang up'))
      renderClient(cfg.status)
      await run()
      await screen.findByText(failMsg(cfg.verb, cfg.partial))
      expect(screen.queryByText(/already completed/)).toBeNull()
      expect(screen.queryByText(/socket hang up/)).toBeNull()
      expect(breadcrumb).toHaveBeenCalledWith('action.rejected', `awards:${cfg.label}`)
      await settled()
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH])
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    // #2066: runBatched must not swallow the signed-out cause into BatchRejected; a signed-out page GET redirects to /login.
    it('(b3) chunk 1 rejects as signed out: the signed-out note, no refresh, controls re-enabled', async () => {
      cfg.action.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
      renderClient(cfg.status)
      await run()
      await screen.findByText(SIGNED_OUT_NOTE)
      await settled()
      await settleProbes()
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH])
      expect(refresh).not.toHaveBeenCalled()
    })

    // A signed-out rejection after chunk 1 committed: keep the completed count, clear the selection, no re-read. The page is NOT re-read, so
    // the completed rows still show their old status: they can no longer be selected or acted on (a retry would transition them a second time).
    it('(b4) chunk 2 rejects as signed out: note + completed count, selection cleared, no refresh, completed rows locked', async () => {
      cfg.action.mockResolvedValueOnce(cfg.ok(AWARDS_MAX_BATCH)).mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
      renderClient(cfg.status)
      await run()
      await screen.findByText(`${SIGNED_OUT_NOTE}${DONE}`)
      await settleProbes()
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH, 1])
      expect(screen.queryByText(`${TOTAL} selected`)).toBeNull()
      expect(refresh).not.toHaveBeenCalled()

      // Chunk 1's rows (Guard 0000 is among them) are locked: no checkbox, no row actions.
      const doneRow = screen.getByLabelText(/^Select Guard 0000 /).closest('tr') as HTMLElement
      expect(within(doneRow).getByRole('checkbox')).toBeDisabled()
      expect(within(doneRow).getAllByRole('button').every(b => (b as HTMLButtonElement).disabled)).toBe(true)
      expect(doneRow.querySelector('[title="Already done"]')).not.toBeNull()

      // Select all now covers only the one row that was never sent.
      fireEvent.click(await screen.findByLabelText(`Select all 1 ${cfg.status} awards in this filter`))
      await screen.findByText('1 selected')
      expect(within(doneRow).getByRole('checkbox')).not.toBeChecked()
      expect(within(bulkBar()).getAllByRole('button', { name: /\(1\)$/ }).length).toBeGreaterThan(0)
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH, 1])
    })

    // #2244: a network drop after chunk 1 committed: the probe may find the server unreachable, so nothing is re-read and the committed rows still show
    // their old status. They must be deselected and locked like the signed-out case, or a retry resends them (a bulk revert steps each one back again).
    it('(b5) chunk 2 rejects on a dropped connection: connection text + count, selection cleared, completed rows locked, only the unsent row selectable', async () => {
      ping.setReachable(false)
      cfg.action.mockResolvedValueOnce(cfg.ok(AWARDS_MAX_BATCH)).mockRejectedValueOnce(new Error('socket hang up'))
      renderClient(cfg.status)
      await run()
      await screen.findByText(failMsg(cfg.verb, cfg.partial, DONE))
      await settleProbes()
      expect(screen.queryByText(/socket hang up/)).toBeNull()
      expect(refresh).not.toHaveBeenCalled()
      expect(screen.queryByText(`${TOTAL} selected`)).toBeNull()

      const doneRow = screen.getByLabelText(/^Select Guard 0000 /).closest('tr') as HTMLElement
      expect(within(doneRow).getByRole('checkbox')).toBeDisabled()
      expect(within(doneRow).getAllByRole('button').every(b => (b as HTMLButtonElement).disabled)).toBe(true)
      expect(doneRow.querySelector('[title="Already done"]')).not.toBeNull()

      fireEvent.click(await screen.findByLabelText(`Select all 1 ${cfg.status} awards in this filter`))
      await screen.findByText('1 selected')
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH, 1])
    })

    it('(c) chunk 1 returns { ok:false } (a partial write inside the call): stops, error without a count, refresh x1', async () => {
      cfg.action.mockResolvedValueOnce({ ok: false, error: 'Only 120 of 500 were updated — refresh and retry the rest' })
      renderClient(cfg.status)
      await run()
      await screen.findByText('Only 120 of 500 were updated — refresh and retry the rest')
      await settled()
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH])
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('(d) all chunks ok: refresh x1 total (not per chunk), selection cleared, no error', async () => {
      cfg.action.mockResolvedValueOnce(cfg.ok(AWARDS_MAX_BATCH)).mockResolvedValueOnce(cfg.ok(1))
      renderClient(cfg.status)
      await run()
      await waitFor(() => expect(screen.queryByText(`${TOTAL} selected`)).toBeNull())
      expect(sizes(cfg.action, cfg.pick)).toEqual([AWARDS_MAX_BATCH, 1])
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })
}

// #724: the login is turned off while the page is open. The middleware turns the call away before anything runs, so the
// page must say why (never "You are signed out") and must not re-read: the re-read lands on the gate's page.
describe('AwardsWorklistClient — a run turned away by the account gate', () => {
  it.each([
    ['chunk 1', 0, LOGIN_NOT_ACTIVE_BODY],
    ['chunk 2', 1, `${LOGIN_NOT_ACTIVE_BODY}${DONE}`],
  ])('%s: the gate sentence and no re-read', async (_name, committed, shown) => {
    if (committed) prepared.mockResolvedValueOnce({ ok: true, prepared: AWARDS_MAX_BATCH })
    prepared.mockRejectedValueOnce(new Error(LOGIN_NOT_ACTIVE_BODY))
    renderClient('pending')
    await selectAll('pending')
    fireEvent.click(within(bulkBar()).getByRole('button', { name: `Mark prepared (${TOTAL})` }))
    await screen.findByText(shown)
    await settleProbes()
    expect(screen.queryByText(new RegExp(SIGNED_OUT_NOTE.slice(0, 18)))).toBeNull()
    expect(prepared).toHaveBeenCalledTimes(committed + 1)
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('AwardsWorklistClient — empty selection is prevented by the UI', () => {
  it('no bulk controls exist until a row is selected, and none after Clear', async () => {
    renderClient('prepared')
    await openTab('prepared')
    expect(screen.queryByText(/selected$/)).toBeNull()
    // One pass over the buttons instead of one whole-document query per name.
    // Count-anchored: a row's own buttons ('Mark awarded Guard 0000', 'Action ··· for …') are not bulk controls.
    const bulkNames = [/^Mark prepared \(/, /^Mark awarded \(/, /^Skip \(/, /^Revert \(/, /^Action ··· for \d+ selected/, /^Clear$/]
    expect(screen.queryAllByRole('button', { name: (n) => bulkNames.some(re => re.test(n)) })).toEqual([])
    fireEvent.click(screen.getByLabelText(`Select all ${TOTAL} prepared awards in this filter`))
    await screen.findByText(`${TOTAL} selected`)
    fireEvent.click(within(bulkBar()).getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(screen.queryByText(`${TOTAL} selected`)).toBeNull())
    expect(screen.queryByRole('button', { name: /^Mark awarded \(/ })).toBeNull()
    expect(prepared).not.toHaveBeenCalled()
    expect(awarded).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('AwardsWorklistClient handlePrepare — one render per run', () => {
  bulkSuite({
    name: 'bulk Mark prepared',
    status: 'pending',
    action: prepared,
    verb: 'Prepare',
    partial: UPDATED,
    label: 'prepare',
    trigger: () => { fireEvent.click(within(bulkBar()).getByRole('button', { name: `Mark prepared (${TOTAL})` })) },
    control: () => within(bulkBar()).getByRole('button', { name: `Mark prepared (${TOTAL})` }),
    ok: n => ({ ok: true, prepared: n }),
    pick: c => c[0] as unknown[],
  })

  it('passes the selected keys and the batch note', async () => {
    prepared.mockResolvedValue({ ok: true, prepared: 1 })
    renderClient('pending', 1)
    fireEvent.click(screen.getByLabelText(/^Select Guard 0000/))
    fireEvent.change(await screen.findByPlaceholderText('Optional note for this batch'), { target: { value: ' hi ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Mark prepared (1)' }))
    await waitFor(() => expect(prepared).toHaveBeenCalledTimes(1))
    expect(prepared).toHaveBeenCalledWith(
      [{ employeeId: 'emp-0000', milestoneYears: 5, anniversaryDate: '2026-10-01' }], 'hi',
    )
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('AwardsWorklistClient handleAward — one render per run', () => {
  bulkSuite({
    name: 'bulk Mark awarded',
    status: 'prepared',
    action: awarded,
    verb: 'Award',
    partial: UPDATED,
    label: 'award',
    trigger: () => { fireEvent.click(within(bulkBar()).getByRole('button', { name: `Mark awarded (${TOTAL})` })) },
    control: () => within(bulkBar()).getByRole('button', { name: `Mark awarded (${TOTAL})` }),
    ok: n => ({ ok: true, awarded: n }),
    pick: c => c[0] as unknown[],
  })

  it('passes the selected award ids', async () => {
    awarded.mockResolvedValue({ ok: true, awarded: 1 })
    renderClient('prepared', 1)
    await openTab('prepared', 1)
    fireEvent.click(screen.getByLabelText(/^Select Guard 0000/))
    fireEvent.click(await screen.findByRole('button', { name: 'Mark awarded (1)' }))
    await waitFor(() => expect(awarded).toHaveBeenCalledWith(['award-0000'], undefined))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('AwardsWorklistClient handleSkip — one render per run', () => {
  bulkSuite({
    name: 'bulk Skip',
    status: 'pending',
    action: skipped,
    verb: 'Skip',
    partial: UPDATED,
    label: 'skip',
    trigger: () => pickMenuItem(bulkMenuTrigger(TOTAL), `Skip (${TOTAL})`),
    control: () => bulkMenuTrigger(TOTAL),
    ok: n => ({ ok: true, skipped: n }),
    pick: c => (c[0] as { pending: unknown[] }).pending,
  })

  it('splits pending keys from prepared award ids', async () => {
    skipped.mockResolvedValue({ ok: true, skipped: 1 })
    renderClient('prepared', 1)
    await openTab('prepared', 1)
    fireEvent.click(screen.getByLabelText(/^Select Guard 0000/))
    await pickMenuItem(bulkMenuTrigger(1), 'Skip (1)')
    await waitFor(() => expect(skipped).toHaveBeenCalledWith({ pending: [], preparedIds: ['award-0000'] }, undefined))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('AwardsWorklistClient handleBulkRevert — one render per run', () => {
  async function confirmRevert() {
    fireEvent.click(within(bulkBar()).getByRole('button', { name: `Revert (${TOTAL})` }))
    fireEvent.click(await dialogBtn(`Revert ${TOTAL}`))
  }
  bulkSuite({
    name: 'bulk Revert',
    status: 'awarded',
    action: bulkRevert,
    verb: 'Revert',
    partial: 'Some rows may already be reverted.',
    label: 'bulk-revert',
    trigger: confirmRevert,
    control: () => within(bulkBar()).getByRole('button', { name: `Revert (${TOTAL})` }),
    ok: n => ({ ok: true, reverted: n, toPrepared: n, toPending: 0, unchanged: 0 }),
    pick: c => c[0] as unknown[],
  })

  it('cancelled confirm: action not called, refresh x0', async () => {
    renderClient('awarded')
    await selectAll('awarded')
    fireEvent.click(within(bulkBar()).getByRole('button', { name: `Revert (${TOTAL})` }))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(bulkRevert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('AwardsWorklistClient handleRevert — one render per click', () => {
  // The row's Revert lives in its "Action ···" menu and always confirms first, in the red box.
  const trigger = () => rowMenuTrigger('Guard 0000')
  async function clickRevert() {
    renderClient('awarded', 3)
    await openTab('awarded', 3)
    await pickMenuItem(trigger(), 'Revert')
    expect(revert).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Revert'))
    await waitFor(() => expect(revert).toHaveBeenCalledTimes(1))
    expect(revert).toHaveBeenCalledWith('award-0000')
  }

  // Catches: one click on a menu item withdrawing an issued award and its certificate, with no confirm.
  it('opens the red confirm first and calls the action only after Revert is confirmed', async () => {
    revert.mockResolvedValue({ ok: true, status: 'prepared' })
    renderClient('awarded', 3)
    await openTab('awarded', 3)
    await pickMenuItem(trigger(), 'Revert')
    const box = await dialog()
    expect(within(box).getByText(/the award stamp and any printed certificate are withdrawn/)).toBeTruthy()
    expect(await dialogBtn('Revert')).toHaveAttribute('data-variant', 'destructive')
    expect(revert).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Revert'))
    await waitFor(() => expect(revert).toHaveBeenCalledWith('award-0000'))
    expect(revert).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Cancel in the confirm: nothing is called, no refresh', async () => {
    renderClient('awarded', 3)
    await openTab('awarded', 3)
    await pickMenuItem(trigger(), 'Revert')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('success: refresh x1, no error', async () => {
    revert.mockResolvedValue({ ok: true, status: 'prepared' })
    await clickRevert()
    await waitFor(() => expect(trigger()).toBeEnabled())
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('returned { ok:false } (stale "row changed"): error shown, refresh x1', async () => {
    revert.mockResolvedValue({ ok: false, error: 'Could not revert — row changed, refresh and retry' })
    await clickRevert()
    await screen.findByText('Could not revert — row changed, refresh and retry')
    await waitFor(() => expect(trigger()).toBeEnabled())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects with the server unreachable: no refresh, the connection toast shows, the fixed failure text stays', async () => {
    ping.setReachable(false)
    revert.mockRejectedValue(new Error('socket hang up'))
    await clickRevert()
    await screen.findByText(failMsg('Revert', 'The row may already be reverted.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(trigger()).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(failMsg('Revert', 'The row may already be reverted.'))).toBeTruthy()
  })

  it('rejects: PR B text (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    revert.mockRejectedValue(new Error('socket hang up'))
    await clickRevert()
    await screen.findByText(failMsg('Revert', 'The row may already be reverted.'))
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'awards:revert')
    await waitFor(() => expect(trigger()).toBeEnabled())
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('AwardsWorklistClient revert confirm — rows that change while it is open', () => {
  // The confirm holds the rows it was opened for. A refresh (the `online` retry, the layout settler) can land under the open box: a row that
  // became Awarded must not be sent to a revert the user confirmed for Prepared rows (the server plans from the current status and would
  // withdraw an issued award and its certificate).
  const awardedNow = (rows: MilestoneAwardRow[]) => rows.map((r, i) => (i === 0 ? { ...r, status: 'awarded' as const } : r))
  const rerenderWith = (view: ReturnType<typeof renderClient>, rows: MilestoneAwardRow[]) =>
    view.rerender(<RefreshGate><AwardsWorklistClient today={TODAY} months={MONTHS} rows={rows} /></RefreshGate>)

  it('single row: a row that became Awarded under the open Prepared confirm is not reverted, and the box closes', async () => {
    const view = renderClient('prepared', 3)
    await openTab('prepared', 3)
    await pickMenuItem(rowMenuTrigger('Guard 0000'), 'Revert')
    await dialog()
    rerenderWith(view, awardedNow(makeRows(3, 'prepared')))
    fireEvent.click(await dialogBtn('Revert'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('bulk: only the rows still Prepared are sent; the one that became Awarded is dropped', async () => {
    bulkRevert.mockResolvedValue({ ok: true, reverted: 2, toPrepared: 0, toPending: 2, unchanged: 0 })
    const view = renderClient('prepared', 3)
    await openTab('prepared', 3)
    fireEvent.click(screen.getByLabelText('Select all 3 prepared awards in this filter'))
    await screen.findByText('3 selected')
    await pickMenuItem(bulkMenuTrigger(3), 'Revert (3)')
    await dialog()
    rerenderWith(view, awardedNow(makeRows(3, 'prepared')))
    fireEvent.click(await dialogBtn('Revert 3'))
    await waitFor(() => expect(bulkRevert).toHaveBeenCalledTimes(1))
    expect(bulkRevert).toHaveBeenCalledWith(['award-0001', 'award-0002'])
  })

  // A revert to Pending deletes the award row; preparing the same milestone again makes a new award (new id) under the same row key and
  // status. The confirmation was for the old award, so it must not withdraw the replacement.
  const replacedNow = (rows: MilestoneAwardRow[]) => rows.map((r, i) => (i === 0 ? { ...r, awardId: 'award-replacement' } : r))

  it('single row: an award replaced under the open confirm (same key and status, new id) is not reverted', async () => {
    const view = renderClient('prepared', 3)
    await openTab('prepared', 3)
    await pickMenuItem(rowMenuTrigger('Guard 0000'), 'Revert')
    await dialog()
    rerenderWith(view, replacedNow(makeRows(3, 'prepared')))
    fireEvent.click(await dialogBtn('Revert'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('bulk: an award replaced under the open confirm is dropped; the untouched rows are sent', async () => {
    bulkRevert.mockResolvedValue({ ok: true, reverted: 2, toPrepared: 0, toPending: 2, unchanged: 0 })
    const view = renderClient('prepared', 3)
    await openTab('prepared', 3)
    fireEvent.click(screen.getByLabelText('Select all 3 prepared awards in this filter'))
    await screen.findByText('3 selected')
    await pickMenuItem(bulkMenuTrigger(3), 'Revert (3)')
    await dialog()
    rerenderWith(view, replacedNow(makeRows(3, 'prepared')))
    fireEvent.click(await dialogBtn('Revert 3'))
    await waitFor(() => expect(bulkRevert).toHaveBeenCalledTimes(1))
    expect(bulkRevert).toHaveBeenCalledWith(['award-0001', 'award-0002'])
  })
})

describe('AwardsWorklistClient paging', () => {
  // Catches: the last page looking empty ("Page 2 / 1", no rows) after a re-read returns a list too short to have that page.
  it('a list that gets shorter under the last page shows the new last page', async () => {
    const view = renderClient('pending', 30)
    await openTab('pending', 30)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Page 2 / 2')
    view.rerender(<RefreshGate><AwardsWorklistClient today={TODAY} months={MONTHS} rows={makeRows(20, 'pending')} /></RefreshGate>)
    expect(screen.getByText('Page 1 / 1')).toBeTruthy()
    expect(screen.getByText('Guard 0000')).toBeTruthy()
  })
})

describe('AwardsWorklistClient phone cards', () => {
  // Catches: the phone card losing its tick, its labelled select-all, or its Revert menu (each is wired separately from the table's, so the
  // table-pinned tests above stay green while a phone user can no longer select or revert).
  it('a card ticks to "1 selected", the labelled select-all takes the whole filter, and the card menu opens and cancels a revert', async () => {
    pinnedView.current = 'cards'
    renderClient('prepared', 3)
    await openTab('prepared', 3)
    await screen.findByText('Select all 3 in this filter')
    fireEvent.click(screen.getByLabelText(/^Select Guard 0000 /))
    await screen.findByText('1 selected')
    fireEvent.click(screen.getByLabelText('Select all 3 prepared awards in this filter'))
    await screen.findByText('3 selected')
    await pickMenuItem(rowMenuTrigger('Guard 0001'), 'Revert')
    expect(within(await dialog()).getByText(/It goes back to Pending and its preparation stamp is removed/)).toBeTruthy()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revert).not.toHaveBeenCalled()
  })
})
