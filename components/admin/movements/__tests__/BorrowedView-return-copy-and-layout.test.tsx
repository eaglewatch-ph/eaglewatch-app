import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'
import { RETURN_TWO_LOANS_MESSAGE } from '@/lib/movements/return-borrowed'
import { SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

// Borrowed Guards, PR 4b: (1) the "Return now" confirm must not promise a restore when the page knows the guard is no longer `borrowed`
// (gm_return_borrowed would only stamp the loan); unknown status keeps today's text. (2) The two-loans notice and "Cancel this loan"
// are separate children of a column, so the long sentence wraps above the button instead of running under it.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const mocks = vi.hoisted(() => ({ returnBorrowedMovement: vi.fn(), extendBorrowedReturn: vi.fn(), cancelLoanSafely: vi.fn(), updateReviewerNotes: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  returnBorrowedMovement: mocks.returnBorrowedMovement,
  extendBorrowedReturn: mocks.extendBorrowedReturn,
  cancelLoanSafely: mocks.cancelLoanSafely,
  updateReviewerNotes: mocks.updateReviewerNotes,
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
let viewMode: 'table' | 'cards' = 'table'
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: viewMode, setView: vi.fn(), isPhone: false }) }))
vi.mock('@/lib/use-card-columns', () => ({
  useCardColumns: () => [2, vi.fn()],
  CARD_GRID_CLASS: { 1: '', 2: '', 3: '', 4: '' },
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/CoverageCell', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementRowActions', async () => (await import('@/__tests__/helpers/borrowed-row-actions-stub')).default)

import BorrowedView, { type BorrowedRow } from '../BorrowedView'

const row = (over: Partial<BorrowedRow>): BorrowedRow => ({
  id: 'm1', guardName: 'Juan Dela Cruz', guardCode: 'G-1', homeName: 'Home Det', borrowingName: 'Borrow Det',
  guardId: 'g-1', openLoanCount: 1, borrowingDetId: 'd2', outDate: '2026-10-01', expectedReturn: '2026-10-10', returnedAt: null, returnedByName: null,
  notes: null, reviewerNotes: null, createdAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup',
  relievers: null, coverage: null, pooledWith: null, safeCancel: null, ...over,
})
const view = (rows: BorrowedRow[]) => render(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
const click = (el: HTMLElement) => act(async () => { fireEvent.click(el) })
async function openReturnDialog(r: BorrowedRow) {
  view([r])
  await click(screen.getByRole('button', { name: /Return now/ }))
  return dialog()
}

const RESTORE = /This will mark the loan returned and restore Juan Dela Cruz to their home detachment Home Det\. The action cannot be undone\./
const NOT_MOVED_LEAVE = 'Juan Dela Cruz is no longer on this loan (now On Vacation Leave). This closes the loan; the guard will not be moved.'

beforeEach(() => { vi.clearAllMocks(); viewMode = 'table' })
afterEach(() => { vi.clearAllMocks() })

describe('the Return now confirm copy follows the guard status the page knows', () => {
  it('borrowed: today\'s restore text', async () => {
    const d = await openReturnDialog(row({ guardStatus: 'borrowed' }))
    expect(d.textContent).toMatch(RESTORE)
  })

  it('unknown status (null): today\'s restore text', async () => {
    const d = await openReturnDialog(row({ guardStatus: null }))
    expect(d.textContent).toMatch(RESTORE)
  })

  it('status not supplied: today\'s restore text', async () => {
    const d = await openReturnDialog(row({}))
    expect(d.textContent).toMatch(RESTORE)
  })

  it('on leave: says the guard is no longer on the loan, names the status, and does not promise a restore', async () => {
    const d = await openReturnDialog(row({ guardStatus: 'on_vacation_leave' }))
    expect(d.textContent).toContain(NOT_MOVED_LEAVE)
    expect(d.textContent).not.toMatch(/restore/)
    expect(within(d).getByRole('button', { name: 'Return now' })).toBeTruthy()
  })
})

describe('the two-loans notice and "Cancel this loan" do not overlap', () => {
  const pair = () => [
    row({ id: 'm1', openLoanCount: 2 }),
    row({ id: 'm2', openLoanCount: 2, safeCancel: { movementId: 'm2', atName: 'Site A', homeName: 'Home Det' } }),
  ]

  for (const mode of ['table', 'cards'] as const) {
    it(`${mode} view: the sentence and the button are separate children of a column, the sentence wraps and is width-capped`, () => {
      viewMode = mode
      view(pair())
      const button = screen.getByRole('button', { name: 'Cancel this loan' })
      const notice = screen.getAllByText(RETURN_TWO_LOANS_MESSAGE)[1].closest('p') as HTMLElement
      const column = button.parentElement as HTMLElement
      expect(column).toBe(notice.parentElement)
      expect(notice.contains(button)).toBe(false)
      expect(column.className).toMatch(/\bflex-col\b/)
      expect(column.className).toMatch(/\bmax-w-/)
      // The table's TableCell is whitespace-nowrap: without this the capped column still renders the sentence on one line,
      // past the table's edge (seen in the 2026-11-12 browser check).
      expect(column.className).toMatch(/\bwhitespace-normal\b/)
      expect(notice.className).not.toMatch(/\bflex-1\b/)
    })
  }
})

// ── The phone card (§10.2) and the filter default ─────────────────────────────────────────────────────────────────

describe('the phone card: a face with one fact line, everything else behind Details', () => {
  // The face's text without its buttons (those are asserted by role), spaces removed so the markup's own gaps do not matter.
  const faceText = (name: string) => {
    const face = screen.getByRole('article', { name }).cloneNode(true) as HTMLElement
    face.querySelectorAll('button').forEach((b) => b.remove())
    return face.textContent?.replace(/\s+/g, '')
  }
  const faceButtons = (name: string) => within(screen.getByRole('article', { name })).getAllByRole('button').map((b) => b.textContent)
  const squash = (t: string) => t.replace(/\s+/g, '')
  const loans = () => [
    row({ id: 'o', guardName: 'Overdue Guard', guardCode: 'G-O', expectedReturn: '2026-10-01', homeDetId: 'dh', notes: 'Cover for leave', reviewerNotes: 'Called the site' }),
    row({
      id: 'r', guardName: 'Returned Guard', guardCode: 'G-R', returnedAt: '2026-10-03T08:00:00Z', returnedByName: 'Ana Cruz',
      placementReviewHref: '/dashboard/admin/deployment/guard-movement/ao?review=1',
    }),
    row({ id: 'h', guardName: 'Closed Home Guard', guardCode: 'G-H', expectedReturn: '2026-10-20', homeClosed: { endDate: '2026-09-30' } }),
    row({ id: 'n', guardName: 'No Date Guard', guardCode: 'G-N', expectedReturn: null }),
  ]
  beforeEach(() => { viewMode = 'cards' })

  // Catches: the card face regrowing (a third chip, a second fact line, the dates grid) after the Details move.
  it('shows the name, the movement chip, at most one status chip and one fact line, then the buttons', () => {
    render(<BorrowedView rows={loans()} today="2026-10-05" filter="all" canEdit />)
    expect(faceText('Overdue Guard')).toBe(squash('Overdue Guard G-O On Duty - Borrowed Overdue At Borrow Det · due back Oct 1, 2026'))
    expect(faceText('Returned Guard')).toBe(squash('Returned Guard G-R On Duty - Borrowed Returned Was at Borrow Det · returned Oct 3, 2026 Review placement'))
    expect(faceText('Closed Home Guard')).toBe(squash('Closed Home Guard G-H On Duty - Borrowed Home store closed At Borrow Det · due back Oct 20, 2026'))
    expect(faceText('No Date Guard')).toBe(squash('No Date Guard G-N On Duty - Borrowed At Borrow Det · no return date'))
    expect(faceButtons('Overdue Guard')).toEqual(['Return now', 'Extend return date…', 'Details'])
  })

  // Catches: a detail lost from the phone (the anti-goal), or a CSS-hidden Details list that stays in the page before it is opened (§10.2 lesson).
  it('keeps Details out of the page until the button is pressed, then shows everything the old card showed', () => {
    render(<BorrowedView rows={loans()} today="2026-10-05" filter="all" canEdit />)
    expect(screen.queryByRole('region')).toBeNull()
    const card = screen.getByRole('article', { name: 'Overdue Guard' })
    fireEvent.click(within(card).getByRole('button', { name: 'Details' }))
    const details = within(card).getByRole('region', { name: 'Details for Overdue Guard' })
    expect(within(details).getByRole('link', { name: 'Home Det' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/dh')
    expect(within(details).getByRole('link', { name: 'Borrow Det' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/d2')
    const text = details.textContent ?? ''
    for (const part of ['Out since', 'Oct 1, 2026', 'Due back', 'Overdue 4d', 'Coverage', 'Reason', 'Cover for leave', 'Remarks', 'Filed by', 'Sup', 'View full report']) {
      expect(text).toContain(part)
    }
    expect(within(details).getByDisplayValue('Called the site')).toBeTruthy()
    expect(within(details).getByRole('link', { name: 'View full report' })).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement/o')
    // the button's aria-controls points at the region
    expect(within(card).getByRole('button', { name: 'Details' })).toHaveAttribute('aria-controls', details.id)
  })

  it('a returned loan keeps its returned line and the Review placement link in Details, and the home-closed chip with its date', () => {
    render(<BorrowedView rows={loans()} today="2026-10-05" filter="all" canEdit />)
    const returned = screen.getByRole('article', { name: 'Returned Guard' })
    fireEvent.click(within(returned).getByRole('button', { name: 'Details' }))
    const line = within(returned).getByTestId('returned-line')
    expect(line.textContent).toContain('Returned by Ana Cruz on October 3, 2026')
    expect(within(line).getByRole('link', { name: 'Review placement' })).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement/ao?review=1')
    const closed = screen.getByRole('article', { name: 'Closed Home Guard' })
    fireEvent.click(within(closed).getByRole('button', { name: 'Details' }))
    expect(within(closed).getByRole('region').textContent).toContain('Home store closed')
  })

  it('a read-only admin sees no main button on the card, only Details', () => {
    render(<BorrowedView rows={loans()} today="2026-10-05" filter="all" canEdit={false} />)
    expect(faceText('Overdue Guard')).toBe(squash('Overdue Guard G-O On Duty - Borrowed Overdue At Borrow Det · due back Oct 1, 2026'))
    expect(faceButtons('Overdue Guard')).toEqual(['Details'])
    expect(screen.queryByRole('button', { name: /Return now|Extend/ })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Review placement' })).toBeNull()
  })
})

describe('Details ignores events that bubble through a portal', () => {
  const noted = () => row({ id: 'p', guardName: 'Portal Guard', notes: 'Cover for leave' })

  // Catches: a click or Enter inside the portaled Reason popover (or an Action menu item) flipping the row's Details row behind it.
  it('table: a click or Enter inside the Reason popover leaves the row collapsed', async () => {
    viewMode = 'table'
    view([noted()])
    const tr = screen.getByText('Portal Guard').closest('tr') as HTMLElement
    await click(within(tr).getByRole('button', { name: 'Cover for leave' }))
    const heading = await screen.findByText('Reason / Notes')
    expect(tr.contains(heading)).toBe(false)
    await click(heading)
    expect(tr).toHaveAttribute('aria-expanded', 'false')
    await act(async () => { fireEvent.keyDown(heading, { key: 'Enter' }) })
    expect(tr).toHaveAttribute('aria-expanded', 'false')
    // the row itself still toggles
    await act(async () => { fireEvent.keyDown(tr, { key: 'Enter' }) })
    expect(tr).toHaveAttribute('aria-expanded', 'true')
  })

  // Catches: tapping the popover text on a phone closing the Details region (and the popover) under the finger.
  it('card: a click inside the Reason popover keeps Details open', async () => {
    viewMode = 'cards'
    view([noted()])
    const card = screen.getByRole('article', { name: 'Portal Guard' })
    await click(within(card).getByRole('button', { name: 'Details' }))
    await click(within(card).getByRole('button', { name: 'Cover for leave' }))
    const heading = await screen.findByText('Reason / Notes')
    expect(card.contains(heading)).toBe(false)
    await click(heading)
    expect(within(card).getByRole('region', { name: 'Details for Portal Guard' })).toBeTruthy()
  })
})

describe('a Remarks save that fails after the phone card closed Details', () => {
  // Catches: the typed remark vanishing with no message when the tap that closes Details also blurs the box and the save is then rejected.
  it('shows the failure on the card instead of dropping it', async () => {
    viewMode = 'cards'
    let rejectSave: (e: Error) => void = () => {}
    mocks.updateReviewerNotes.mockReturnValue(new Promise((_, reject) => { rejectSave = reject }))
    view([row({ id: 'r1', guardName: 'Remark Guard' })])
    const card = screen.getByRole('article', { name: 'Remark Guard' })
    await click(within(card).getByRole('button', { name: 'Details' }))
    const box = within(card).getByPlaceholderText('Add remarks…')
    await act(async () => { fireEvent.change(box, { target: { value: 'typed note' } }) })
    await act(async () => { fireEvent.blur(box) })
    await click(within(card).getByRole('button', { name: 'Details' }))
    expect(within(card).queryByRole('region')).toBeNull()
    await act(async () => { rejectSave(new Error('network')) })
    expect(mocks.updateReviewerNotes).toHaveBeenCalledWith('r1', 'typed note')
    expect(within(card).getByText(/Remarks/)).toBeTruthy()
    // Catches: a later successful save on the reopened Details leaving "could not be saved" on the card until reload.
    mocks.updateReviewerNotes.mockResolvedValue({ ok: true })
    await click(within(card).getByRole('button', { name: 'Details' }))
    const box2 = within(card).getByPlaceholderText('Add remarks…')
    await act(async () => { fireEvent.change(box2, { target: { value: 'typed note 2' } }) })
    await act(async () => { fireEvent.blur(box2) })
    expect(mocks.updateReviewerNotes).toHaveBeenLastCalledWith('r1', 'typed note 2')
    expect(within(card).queryByText(/may already be saved/)).toBeNull()
  })
})

describe('a late Remarks retry success vs a newer error on the same card', () => {
  async function failFirstSaveThenCloseDetails(firstError: Error = new Error('network')) {
    viewMode = 'cards'
    // The first save is rejected only after Details closed (the phone-card tap that blurs the box), so the failure lands on the card's own line.
    const first = deferred<never>()
    mocks.updateReviewerNotes.mockReturnValueOnce(first.promise)
    view([row({ id: 'r1', guardName: 'Remark Guard' })])
    const card = screen.getByRole('article', { name: 'Remark Guard' })
    const typeAndBlur = async (text: string) => {
      const box = within(card).getByPlaceholderText('Add remarks…')
      await act(async () => { fireEvent.change(box, { target: { value: text } }) })
      await act(async () => { fireEvent.blur(box) })
    }
    await click(within(card).getByRole('button', { name: 'Details' }))
    await typeAndBlur('first')
    await click(within(card).getByRole('button', { name: 'Details' }))
    await act(async () => { first.reject(firstError) })
    expect(within(card).getByText(/may already be saved|You are signed out/)).toBeTruthy()
    return { card, typeAndBlur }
  }

  // Catches: a Remarks retry that resolves after a Return failure erasing the Return error (the callback judged against the render it started in).
  it('keeps the newer Return error when the retry succeeds late', async () => {
    const { card, typeAndBlur } = await failFirstSaveThenCloseDetails()
    // The retry is started and left pending; it holds the callback from this render.
    const retry = deferred<{ ok: true }>()
    mocks.updateReviewerNotes.mockReturnValueOnce(retry.promise)
    await click(within(card).getByRole('button', { name: 'Details' }))
    await typeAndBlur('second')
    // A newer failure from another action on the same card.
    mocks.returnBorrowedMovement.mockResolvedValue({ ok: false, error: 'Not an active borrowed loan.' })
    await click(within(card).getByRole('button', { name: /Return now/ }))
    await click(await dialogBtn('Return now'))
    expect(await within(card).findByText('Not an active borrowed loan.')).toBeTruthy()
    await act(async () => { retry.resolve({ ok: true }) })
    expect(within(card).getByText('Not an active borrowed loan.')).toBeTruthy()
    expect(within(card).queryByText(/may already be saved/)).toBeNull()
  })

  const signedOut = () => Object.assign(new Error('x'), { digest: SIGNED_OUT_DIGEST })

  // Catches: a retry success erasing a Return failure whose text equals the Remarks one (a signed-out rejection gives both the same note).
  it('keeps a newer Return error that has the same text as the Remarks error', async () => {
    const { card, typeAndBlur } = await failFirstSaveThenCloseDetails(signedOut())
    const retry = deferred<{ ok: true }>()
    mocks.updateReviewerNotes.mockReturnValueOnce(retry.promise)
    await click(within(card).getByRole('button', { name: 'Details' }))
    await typeAndBlur('second')
    mocks.returnBorrowedMovement.mockRejectedValue(signedOut())
    await click(within(card).getByRole('button', { name: /Return now/ }))
    await click(await dialogBtn('Return now'))
    await act(async () => { await Promise.resolve() })
    expect(within(card).getByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await act(async () => { retry.resolve({ ok: true }) })
    expect(within(card).getByText(SIGNED_OUT_NOTE)).toBeTruthy()
  })

  // Catches: a Return failure and the retry success landing in the same batch, the retry's clear being applied after the Return error.
  it('keeps the Return error when the Return failure and the retry success arrive together', async () => {
    const { card, typeAndBlur } = await failFirstSaveThenCloseDetails()
    const retry = deferred<{ ok: true }>()
    mocks.updateReviewerNotes.mockReturnValueOnce(retry.promise)
    await click(within(card).getByRole('button', { name: 'Details' }))
    await typeAndBlur('second')
    const ret = deferred<{ ok: false; error: string }>()
    mocks.returnBorrowedMovement.mockReturnValue(ret.promise)
    await click(within(card).getByRole('button', { name: /Return now/ }))
    await click(await dialogBtn('Return now'))
    await act(async () => {
      ret.resolve({ ok: false, error: 'Not an active borrowed loan.' })
      retry.resolve({ ok: true })
    })
    expect(within(card).getByText('Not an active borrowed loan.')).toBeTruthy()
  })

  // Catches: a retry success erasing a Return error reported by the table row (a different component than the card the retry started in).
  it('keeps a Return error that a table row reports after the view switched to cards', async () => {
    viewMode = 'table'
    const ret = deferred<{ ok: false; error: string }>()
    mocks.returnBorrowedMovement.mockReturnValue(ret.promise)
    const first = deferred<never>()
    mocks.updateReviewerNotes.mockReturnValueOnce(first.promise)
    const rows = [row({ id: 'r1', guardName: 'Remark Guard' })]
    const { rerender } = view(rows)
    await click(screen.getByRole('button', { name: /Return now/ }))
    await click(await dialogBtn('Return now'))
    viewMode = 'cards'
    rerender(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
    const card = screen.getByRole('article', { name: 'Remark Guard' })
    const typeAndBlur = async (text: string) => {
      const box = within(card).getByPlaceholderText('Add remarks…')
      await act(async () => { fireEvent.change(box, { target: { value: text } }) })
      await act(async () => { fireEvent.blur(box) })
    }
    await click(within(card).getByRole('button', { name: 'Details' }))
    await typeAndBlur('first')
    await click(within(card).getByRole('button', { name: 'Details' }))
    await act(async () => { first.reject(new Error('network')) })
    expect(within(card).getByText(/may already be saved|You are signed out/)).toBeTruthy()
    const retry = deferred<{ ok: true }>()
    mocks.updateReviewerNotes.mockReturnValueOnce(retry.promise)
    await click(within(card).getByRole('button', { name: 'Details' }))
    await typeAndBlur('second')
    await act(async () => { ret.resolve({ ok: false, error: 'Not an active borrowed loan.' }) })
    expect(within(card).getByText('Not an active borrowed loan.')).toBeTruthy()
    await act(async () => { retry.resolve({ ok: true }) })
    expect(within(card).getByText('Not an active borrowed loan.')).toBeTruthy()
  })

  // Catches: a retry success from a card that has since unmounted erasing the failure a newer card instance of the same row is showing.
  it('keeps a newer card\'s Remarks error when an older, unmounted card\'s retry succeeds', async () => {
    viewMode = 'cards'
    const rows = [row({ id: 'r1', guardName: 'Remark Guard' })]
    const { rerender } = view(rows)
    const typeAndBlur = async (card: HTMLElement, text: string) => {
      const box = within(card).getByPlaceholderText('Add remarks…')
      await act(async () => { fireEvent.change(box, { target: { value: text } }) })
      await act(async () => { fireEvent.blur(box) })
    }
    const cardNow = () => screen.getByRole('article', { name: 'Remark Guard' })
    // Card A: a save fails after Details closed, then its retry is started and left pending.
    const aFirst = deferred<never>()
    mocks.updateReviewerNotes.mockReturnValueOnce(aFirst.promise)
    await click(within(cardNow()).getByRole('button', { name: 'Details' }))
    await typeAndBlur(cardNow(), 'a1')
    await click(within(cardNow()).getByRole('button', { name: 'Details' }))
    await act(async () => { aFirst.reject(new Error('network')) })
    expect(within(cardNow()).getByText(/may already be saved/)).toBeTruthy()
    const aRetry = deferred<{ ok: true }>()
    mocks.updateReviewerNotes.mockReturnValueOnce(aRetry.promise)
    await click(within(cardNow()).getByRole('button', { name: 'Details' }))
    await typeAndBlur(cardNow(), 'a2')
    // The card unmounts and a new instance of the same row mounts (view switch and back).
    viewMode = 'table'
    rerender(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
    viewMode = 'cards'
    rerender(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
    // Card B: its own save fails after Details closed.
    const bFirst = deferred<never>()
    mocks.updateReviewerNotes.mockReturnValueOnce(bFirst.promise)
    await click(within(cardNow()).getByRole('button', { name: 'Details' }))
    await typeAndBlur(cardNow(), 'b1')
    await click(within(cardNow()).getByRole('button', { name: 'Details' }))
    await act(async () => { bFirst.reject(new Error('network')) })
    expect(within(cardNow()).getByText(/may already be saved/)).toBeTruthy()
    await act(async () => { aRetry.resolve({ ok: true }) })
    expect(within(cardNow()).getByText(/may already be saved/)).toBeTruthy()
  })

  // Catches: an older retry's late success (judged against the failure shown when it ARRIVES, not when it started) erasing a newer failure on the same card.
  it('keeps the newer Remarks error when an earlier retry on the same card succeeds late', async () => {
    viewMode = 'cards'
    const rows = [row({ id: 'r1', guardName: 'Remark Guard' })]
    view(rows)
    const cardNow = () => screen.getByRole('article', { name: 'Remark Guard' })
    const typeAndBlur = async (text: string) => {
      const box = within(cardNow()).getByPlaceholderText('Add remarks…')
      await act(async () => { fireEvent.change(box, { target: { value: text } }) })
      await act(async () => { fireEvent.blur(box) })
    }
    const toggle = () => click(within(cardNow()).getByRole('button', { name: 'Details' }))
    // The first save fails after Details closed (failure 1).
    const s0 = deferred<never>()
    mocks.updateReviewerNotes.mockReturnValueOnce(s0.promise)
    await toggle(); await typeAndBlur('x0'); await toggle()
    await act(async () => { s0.reject(new Error('network')) })
    // Retry 1 starts and is left pending; Details closes under it.
    const r1 = deferred<{ ok: true }>()
    mocks.updateReviewerNotes.mockReturnValueOnce(r1.promise)
    await toggle(); await typeAndBlur('x1'); await toggle()
    // Retry 2 starts from a fresh box and fails after Details closed (failure 2, different text).
    const r2 = deferred<{ ok: false; error: string }>()
    mocks.updateReviewerNotes.mockReturnValueOnce(r2.promise)
    await toggle(); await typeAndBlur('x2'); await toggle()
    await act(async () => { r2.resolve({ ok: false, error: 'Remarks are locked for this loan.' }) })
    expect(within(cardNow()).getByText('Remarks are locked for this loan.')).toBeTruthy()
    await act(async () => { r1.resolve({ ok: true }) })
    expect(within(cardNow()).getByText('Remarks are locked for this loan.')).toBeTruthy()
  })

  // Catches: a card remounted by a view switch rejecting its own retry success, leaving the Remarks error on screen until reload.
  it('a retry that succeeds on a remounted card clears the Remarks error', async () => {
    viewMode = 'cards'
    const rows = [row({ id: 'r1', guardName: 'Remark Guard' })]
    const { rerender } = view(rows)
    const cardNow = () => screen.getByRole('article', { name: 'Remark Guard' })
    const typeAndBlur = async (text: string) => {
      const box = within(cardNow()).getByPlaceholderText('Add remarks…')
      await act(async () => { fireEvent.change(box, { target: { value: text } }) })
      await act(async () => { fireEvent.blur(box) })
    }
    const toggle = () => click(within(cardNow()).getByRole('button', { name: 'Details' }))
    const first = deferred<never>()
    mocks.updateReviewerNotes.mockReturnValueOnce(first.promise)
    await toggle(); await typeAndBlur('x0'); await toggle()
    await act(async () => { first.reject(new Error('network')) })
    expect(within(cardNow()).getByText(/may already be saved/)).toBeTruthy()
    viewMode = 'table'
    rerender(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
    viewMode = 'cards'
    rerender(<BorrowedView rows={rows} today="2026-10-05" filter="active" canEdit />)
    expect(within(cardNow()).getByText(/may already be saved/)).toBeTruthy()
    mocks.updateReviewerNotes.mockResolvedValueOnce({ ok: true })
    await toggle(); await typeAndBlur('x1')
    expect(within(cardNow()).queryByText(/may already be saved/)).toBeNull()
  })

  // Catches: the fix leaving a stale "may already be saved" line after a retry that succeeds with nothing newer on the card.
  it('a retry that succeeds with no newer error clears the Remarks error', async () => {
    const { card, typeAndBlur } = await failFirstSaveThenCloseDetails()
    mocks.updateReviewerNotes.mockResolvedValueOnce({ ok: true })
    await click(within(card).getByRole('button', { name: 'Details' }))
    await typeAndBlur('second')
    expect(within(card).queryByText(/may already be saved/)).toBeNull()
  })
})

describe('the filter chips open on the loans that need action', () => {
  const rowsWith = (overdue: boolean) => [
    row({ id: 'a', guardName: 'Active Guard', guardCode: 'G-A', expectedReturn: '2026-10-20' }),
    ...(overdue ? [row({ id: 'o', guardName: 'Overdue Guard', guardCode: 'G-O', expectedReturn: '2026-10-01' })] : []),
  ]
  const pressed = () => within(screen.getByRole('group', { name: 'Which loans' })).getAllByRole('button', { pressed: true }).map((b) => b.textContent?.replace(/\s+/g, ' ').trim())

  // Catches: the page hiding overdue loans behind Active when no ?filter= is given.
  it('no ?filter= and an overdue loan: Overdue is pressed and only overdue loans show', () => {
    render(<BorrowedView rows={rowsWith(true)} today="2026-10-05" canEdit />)
    expect(pressed()).toEqual(['Overdue 1'])
    expect(screen.getByText('Overdue Guard')).toBeTruthy()
    expect(screen.queryByText('Active Guard')).toBeNull()
  })

  it('no ?filter= and nothing overdue: Active is pressed', () => {
    render(<BorrowedView rows={rowsWith(false)} today="2026-10-05" canEdit />)
    expect(pressed()).toEqual(['Active 1'])
    expect(screen.getByText('Active Guard')).toBeTruthy()
  })

  // Catches: the default overriding the Out Guards "borrowed guards overdue" deep link (or an explicit Active choice).
  it('an explicit ?filter=active wins over the Overdue default', () => {
    render(<BorrowedView rows={rowsWith(true)} today="2026-10-05" filter="active" canEdit />)
    expect(pressed()).toEqual(['Active 1'])
    expect(screen.getByText('Active Guard')).toBeTruthy()
    expect(screen.queryByText('Overdue Guard')).toBeNull()
  })

  it('the chips read Overdue, Active, Returned, All in that order', () => {
    render(<BorrowedView rows={rowsWith(true)} today="2026-10-05" canEdit />)
    expect(within(screen.getByRole('group', { name: 'Which loans' })).getAllByRole('button').map((b) => b.textContent?.replace(/\s+/g, ' ').trim()))
      .toEqual(['Overdue 1', 'Active 1', 'Returned 0', 'All 2'])
  })
})
