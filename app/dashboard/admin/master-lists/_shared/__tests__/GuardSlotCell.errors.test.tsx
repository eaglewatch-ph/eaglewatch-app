// A rejected save / clear / move must not escape the async transition (React reports that as an
// uncaught error). The popover stays open so the typed input survives, the undo history is NOT
// told about a write that never landed, and the user gets a fixed sentence (never the caught text) while the
// cell re-reads its props once.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const { saveSlot, clearSlot, moveSlot, getRecentStarters, recordOp } = vi.hoisted(() => ({
  saveSlot: vi.fn(), clearSlot: vi.fn(), moveSlot: vi.fn(), getRecentStarters: vi.fn(), recordOp: vi.fn(),
}))
vi.mock('../slot-actions', () => ({
  saveSlot: (...a: unknown[]) => saveSlot(...a),
  clearSlot: (...a: unknown[]) => clearSlot(...a),
  moveSlot: (...a: unknown[]) => moveSlot(...a),
  getRecentStarters: (...a: unknown[]) => getRecentStarters(...a),
}))
vi.mock('../UndoRedoProvider', () => ({ useUndoRedo: () => ({ recordOp }) }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import GuardSlotCell from '../GuardSlotCell'

// Production builds redact a thrown server error: a boilerplate message plus a `digest`.
const redacted = () => Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '1234567890' })

const renderCell = () => render(
  <GuardSlotCell
    detachmentId="det-1" slotNumber={1} guardName="Juan Cruz" guardPhone="09171234567"
    employeeId={null} isReliever={false} guardOptions={[]} mode="tile" canEdit canMoveToReliever
  />,
)
const openPopover = () => { fireEvent.click(screen.getByText('Juan Cruz')); return screen.findByRole('button', { name: 'Save' }) }
// The popover is the only thing that renders the "Move to:" row.
const popoverOpen = () => screen.queryByText('Move to:') !== null

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  saveSlot.mockResolvedValue({ status: 'saved', persisted: { name: 'Juan Cruz', phone: '09171234567', employeeId: null } })
  clearSlot.mockResolvedValue('cleared')
  moveSlot.mockResolvedValue({ status: 'moved', displaced: null })
  getRecentStarters.mockResolvedValue([])
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

const cases = [
  { name: 'save', act: () => fireEvent.click(screen.getByRole('button', { name: 'Save' })), action: saveSlot, verb: 'save', rejected: 'Save failed — check your connection and try again. It may already be saved.' },
  { name: 'clear', act: () => fireEvent.click(screen.getByRole('button', { name: 'Clear' })), action: clearSlot, verb: 'clear', rejected: 'Clear failed — check your connection and try again. It may already be cleared.' },
  { name: 'move', act: () => fireEvent.click(screen.getByRole('button', { name: '3' })), action: moveSlot, verb: 'move', rejected: 'Move failed — check your connection and try again. It may already be moved.' },
]

describe.each(cases)('GuardSlotCell $name', (c) => {
  it('success records one undo op and closes the popover (baseline)', async () => {
    renderCell()
    await openPopover()
    c.act()
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(c.action).toHaveBeenCalledTimes(1)
    expect(recordOp).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records it, re-reads once; popover stays open; no undo op recorded', async () => {
    c.action.mockRejectedValueOnce(new Error('Forbidden: this detachment is not in your scope.'))
    renderCell()
    await openPopover()
    c.act()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejected))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Forbidden'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', `slot-cell:${c.verb}`)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(recordOp).not.toHaveBeenCalled()
    expect(popoverOpen()).toBe(true)
    // the controls are usable again for a retry
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
  })

  it('a redacted production error gets the same maybe-done sentence, not the boilerplate, and re-reads once', async () => {
    c.action.mockRejectedValueOnce(redacted())
    renderCell()
    await openPopover()
    c.act()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejected))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Server Components render'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', `slot-cell:${c.verb}`)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // a redacted throw may have come after the write: one authoritative re-read
    expect(recordOp).not.toHaveBeenCalled()
    expect(popoverOpen()).toBe(true)
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast shows, the fixed text stays and the popover stays open', async () => {
    ping.setReachable(false)
    c.action.mockRejectedValueOnce(new Error('Forbidden: this detachment is not in your scope.'))
    renderCell()
    await openPopover()
    c.act()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejected))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(popoverOpen()).toBe(true)
    expect(recordOp).not.toHaveBeenCalled()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    c.action.mockRejectedValueOnce('boom')
    renderCell()
    await openPopover()
    c.act()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejected))
  })

  it('NEXT_REDIRECT shows no toast and records nothing', async () => {
    c.action.mockRejectedValueOnce(nextRedirect())
    renderCell()
    await openPopover()
    c.act()
    await waitFor(() => expect(c.action).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(recordOp).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a retry after a failure succeeds and then records the op once', async () => {
    c.action.mockRejectedValueOnce(new Error('Temporary'))
    renderCell()
    await openPopover()
    c.act()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejected))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    c.act()
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(recordOp).toHaveBeenCalledTimes(1)
  })
})

describe('GuardSlotCell move — an ok move that revalidated nothing', () => {
  it('still runs the refresh an earlier unreachable rejection left owed', async () => {
    ping.setReachable(false)
    moveSlot.mockRejectedValueOnce(new Error('network'))
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: '3' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await waitFor(() => expect(screen.getByRole('button', { name: '3' })).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: '3' })) // moved: ok
    await waitFor(() => expect(popoverOpen()).toBe(false))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a clean ok move owes nothing: no refresh', async () => {
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: '3' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('GuardSlotCell move — compare-and-swap outcome', () => {
  it('moved records the undo op with the moved guard and the displaced one', async () => {
    moveSlot.mockResolvedValue({ status: 'moved', displaced: { name: 'Pedro', phone: null, employeeId: 'e2' } })
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: '3' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    const guard = { name: 'Juan Cruz', phone: '09171234567', employeeId: null }
    expect(moveSlot).toHaveBeenCalledWith('det-1', 1, 3, { src: guard })
    expect(recordOp).toHaveBeenCalledWith({
      kind: 'move', detId: 'det-1', from: 1, to: 3, guard, displaced: { name: 'Pedro', phone: null, employeeId: 'e2' },
    })
  })

  it('stale records NO undo op, tells the user, and re-reads once', async () => {
    moveSlot.mockResolvedValue({ status: 'stale' })
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: '3' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This slot was updated — refreshed. Try the move again.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(recordOp).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

describe('GuardSlotCell clear — only a real clear is undoable', () => {
  it('an "unchanged" answer (the slot was already empty) records NO undo op but still closes the popover', async () => {
    clearSlot.mockResolvedValue('unchanged')
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(clearSlot).toHaveBeenCalledTimes(1)
    expect(recordOp).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a "cleared" answer records the undo op with the cell\'s guard as prev', async () => {
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(recordOp).toHaveBeenCalledWith({
      kind: 'save', detId: 'det-1', slot: 1,
      prev: { name: 'Juan Cruz', phone: '09171234567', employeeId: null },
      next: { name: null, phone: null, employeeId: null },
    })
  })
})

describe('GuardSlotCell clear — compare-and-swap on what the cell shows (R2-F2)', () => {
  it('passes the cell\'s guard as the expectation', async () => {
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(clearSlot).toHaveBeenCalledWith('det-1', 1, { expect: { name: 'Juan Cruz', phone: '09171234567', employeeId: null } })
  })

  it('a "stale" answer (another user changed the slot) records NO undo op, tells the user, and re-reads once', async () => {
    clearSlot.mockResolvedValue('stale')
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This slot was updated — refreshed. Try the clear again.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(recordOp).not.toHaveBeenCalled()
    expect(popoverOpen()).toBe(false)
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

describe('GuardSlotCell save — an "unchanged" answer is not undoable (R2-F3)', () => {
  it('records NO undo op but still closes the popover', async () => {
    saveSlot.mockResolvedValue({ status: 'unchanged', persisted: { name: null, phone: null, employeeId: null } })
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(recordOp).not.toHaveBeenCalled()
  })
})

describe('GuardSlotCell save — compare-and-swap on what the cell shows (R3-F1)', () => {
  it('passes the cell\'s guard as the expectation', async () => {
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(saveSlot).toHaveBeenCalledWith('det-1', 1, 'Juan Cruz', '09171234567', null, {
      expect: { name: 'Juan Cruz', phone: '09171234567', employeeId: null },
    })
  })

  // INTENTIONAL, REVIEWED behaviour change (#2247): a stale Save used to leave the editor open with the OLD form, so a
  // one-click retry could overwrite the new occupant. It now closes the popover like Clear and Move do on 'stale'.
  it('a "stale" answer records NO undo op, tells the user, re-reads once, and CLOSES the editor (#2247)', async () => {
    saveSlot.mockResolvedValue({ status: 'stale', persisted: { name: 'Juan Cruz', phone: '09171234567', employeeId: null } })
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This slot was updated — refreshed.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(recordOp).not.toHaveBeenCalled()
    expect(popoverOpen()).toBe(false)
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

describe('GuardSlotCell save — a pick-limit refusal', () => {
  it('shows the wait text (not the "may already be saved" text), keeps the editor open, records no undo op and does not re-read', async () => {
    saveSlot.mockResolvedValue({ status: 'rate_limited', message: 'Too many guard picks — wait.', retryAfter: 60 })
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Too many guard picks — wait.'))
    expect(recordOp).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(popoverOpen()).toBe(true)
  })

  // A save can commit with its response lost while its recovery refresh cannot reach the server (the refresh stays OWED). The next pick being
  // refused still proves the server was reached and clears that debt: the refusal wrote and revalidated nothing, so it must run the refresh itself.
  it('still runs the refresh an earlier unreachable rejection left owed (the cell would keep the old occupant)', async () => {
    ping.setReachable(false)
    saveSlot.mockRejectedValueOnce(new Error('network'))
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    saveSlot.mockResolvedValue({ status: 'rate_limited', message: 'Too many guard picks — wait.', retryAfter: 60 })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Too many guard picks — wait.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(popoverOpen()).toBe(true)
  })
})

describe('GuardSlotCell save — the undo op records what was PERSISTED', () => {
  it('uses the identity saveSlot returned (trimmed / canonical), not what was typed or picked', async () => {
    saveSlot.mockResolvedValue({ status: 'saved', persisted: { name: 'Juan Dela Cruz', phone: '0917', employeeId: 'e1' } })
    renderCell()
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(popoverOpen()).toBe(false))
    expect(recordOp).toHaveBeenCalledWith({
      kind: 'save', detId: 'det-1', slot: 1,
      prev: { name: 'Juan Cruz', phone: '09171234567', employeeId: null },
      next: { name: 'Juan Dela Cruz', phone: '0917', employeeId: 'e1' },
    })
  })
})

describe('GuardSlotCell move — an empty cell offers no move', () => {
  it('renders no "Move to:" row for a cell holding nothing, and never calls moveSlot', async () => {
    render(
      <GuardSlotCell
        detachmentId="det-1" slotNumber={1} guardName={null} guardPhone={null}
        employeeId={null} isReliever={false} guardOptions={[]} mode="tile" canEdit canMoveToReliever
      />,
    )
    fireEvent.click(screen.getByText('+'))
    await screen.findByRole('button', { name: 'Save' })
    expect(screen.queryByText('Move to:')).toBeNull()
    expect(screen.queryByRole('button', { name: '3' })).toBeNull()
    expect(moveSlot).not.toHaveBeenCalled()
  })
})

describe('GuardSlotCell clear — failed clear keeps the typed values', () => {
  it('does not blank the form fields when the clear rejects', async () => {
    clearSlot.mockRejectedValueOnce(new Error('network'))
    renderCell()
    await openPopover()
    // An unlinked guard opens straight into manual entry (editable name field)
    const nameInput = screen.getAllByRole('textbox')[0] as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: 'Pedro Reyes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Clear failed — check your connection and try again. It may already be cleared.'))
    expect((screen.getAllByRole('textbox')[0] as HTMLInputElement).value).toBe('Pedro Reyes')
  })
})

const boxCell = (over: Partial<React.ComponentProps<typeof GuardSlotCell>> = {}) => (
  <GuardSlotCell
    detachmentId="det-1" slotNumber={1} guardName="Juan Cruz" guardPhone="09171234567"
    employeeId={null} isReliever={false} guardOptions={[]} mode="tile" canEdit canMoveToReliever {...over}
  />
)
const inTable = (el: React.ReactNode) => <table><tbody><tr>{el}</tr></tbody></table>

describe('GuardSlotCell box — no card or table can clip it', () => {
  it('tile: opens as a dialog outside the card, with Save, Clear and Close', async () => {
    const { container } = render(boxCell())
    await openPopover()
    const dialog = screen.getByRole('dialog')
    expect(container.contains(dialog)).toBe(false)
    for (const name of ['Save', 'Clear', 'Close']) expect(within(dialog).getByRole('button', { name })).toBeTruthy()
  })

  it('cell: opens as a popover outside the table', async () => {
    const { container } = render(inTable(boxCell({ mode: 'cell' })))
    await openPopover()
    const dialog = screen.getByRole('dialog')
    expect(container.contains(dialog)).toBe(false)
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeTruthy()
  })

  // Catches: pressing the open box again closing the popover and throwing away what was typed (#752).
  it.each([
    { what: 'cell', props: {}, wrap: inTable, box: /Slot 1.*Juan Cruz/ },
    { what: 'tall rowSpan cell', props: { rowSpan: 3 }, wrap: inTable, box: /Slot 1.*Juan Cruz/ },
    { what: 'mark', props: { mark: true }, wrap: (el: React.ReactNode) => el, box: /Saved as reliever here: Juan Cruz/ },
  ])('$what: pressing the open box again keeps the typed text; a press elsewhere still closes it', async ({ props, wrap, box }) => {
    const user = userEvent.setup()
    render(<>{wrap(boxCell({ mode: 'cell', ...props }))}<p>elsewhere</p></>)
    const trigger = screen.getByRole('button', { name: box })
    await user.click(trigger)
    const name = await screen.findByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Pedro Reyes')
    await user.click(trigger)
    expect(screen.getByLabelText('Name')).toHaveValue('Pedro Reyes')
    await user.click(screen.getByText('elsewhere'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it.each(['tile', 'cell'] as const)('%s: a click inside keeps the typed text; Close closes and the click does not reopen it', async (mode) => {
    render(mode === 'cell' ? inTable(boxCell({ mode })) : boxCell({ mode }))
    await openPopover()
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'Pedro Reyes' } })
    fireEvent.click(screen.getByText('Move to:'))
    expect((screen.getAllByRole('textbox')[0] as HTMLInputElement).value).toBe('Pedro Reyes')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('cell: a failed save keeps the popover and what was typed', async () => {
    saveSlot.mockRejectedValueOnce(new Error('network'))
    render(inTable(boxCell({ mode: 'cell' })))
    await openPopover()
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'Pedro Reyes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect((screen.getAllByRole('textbox')[0] as HTMLInputElement).value).toBe('Pedro Reyes')
  })

  it.each(['tile', 'cell'] as const)('%s: a view-only admin cannot open it (a portal escapes the disabled fieldset)', (mode) => {
    const el = boxCell({ mode, canEdit: false })
    render(mode === 'cell' ? inTable(el) : el)
    fireEvent.click(screen.getByText('Juan Cruz'))
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })
})

describe('GuardSlotCell move to the reliever place', () => {
  it('is not offered at a store that is not the group reliever store (it would save the guard where no page shows)', async () => {
    render(boxCell({ canMoveToReliever: false }))
    await openPopover()
    expect(screen.queryByRole('button', { name: 'Reliever' })).toBeNull()
    expect(screen.queryByRole('button', { name: '5' })).toBeNull()
  })

  it('is offered as "Reliever" at the group reliever store and moves to place 5', async () => {
    render(boxCell())
    await openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Reliever' }))
    await waitFor(() => expect(moveSlot).toHaveBeenCalledWith('det-1', 1, 5, expect.anything()))
  })
})

describe('GuardSlotCell mark — a reliever saved at a store whose place 5 the page does not show', () => {
  const MARK = /Saved as reliever here: Juan Cruz/

  it.each(['tile', 'cell'] as const)('%s: names the guard and opens that place, with moves to 1-4', async (mode) => {
    render(boxCell({ mode, mark: true, slotNumber: 5, canMoveToReliever: false }))
    fireEvent.click(screen.getByRole('button', { name: MARK }))
    const dialog = await screen.findByRole('dialog')
    for (const n of ['1', '2', '3', '4', 'Save', 'Clear']) expect(within(dialog).getByRole('button', { name: n })).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Reliever' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(clearSlot).toHaveBeenCalledWith('det-1', 5, expect.anything()))
  })

  it('is plain text for a view-only admin', () => {
    render(boxCell({ mark: true, slotNumber: 5, canEdit: false }))
    expect(screen.getByText(MARK)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })
})

// The box used to be a clickable <td>/<div> with nothing to focus: only a mouse could open a slot.
describe('GuardSlotCell box — keyboard', () => {
  const inMode = (mode: 'tile' | 'cell', over: Partial<React.ComponentProps<typeof GuardSlotCell>> = {}) =>
    mode === 'cell' ? inTable(boxCell({ mode, ...over })) : boxCell({ mode, ...over })

  it.each(['tile', 'cell'] as const)('%s: Tab reaches the box by its slot and guard, Enter opens the editor', async (mode) => {
    const user = userEvent.setup()
    render(inMode(mode))
    await user.tab()
    expect(screen.getByRole('button', { name: /Slot 1.*Juan Cruz.*09171234567/ })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it.each(['tile', 'cell'] as const)('%s: Escape gives the focus back to the box', async (mode) => {
    const user = userEvent.setup()
    render(inMode(mode))
    await user.tab()
    const box = screen.getByRole('button', { name: /Slot 1.*Juan Cruz/ })
    await user.keyboard('{Enter}')
    await screen.findByRole('button', { name: 'Save' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(popoverOpen()).toBe(false))
    await waitFor(() => expect(box).toHaveFocus())
  })

  it.each(['tile', 'cell'] as const)('%s: an empty slot is a button that says it is empty', async (mode) => {
    const user = userEvent.setup()
    render(inMode(mode, { guardName: null, guardPhone: null }))
    await user.tab()
    expect(screen.getByRole('button', { name: /Slot 1.*empty/ })).toHaveFocus()
    await user.keyboard(' ')
    expect(await screen.findByRole('button', { name: 'Save' })).toBeTruthy()
  })
})

describe('GuardSlotCell vacant post — guards who filed a Start here lately (#625)', () => {
  const option = (n: number) => ({ id: `g${n}`, full_name: `Guard Number ${n}`, guard_code: `100${n}`, phone: null, detachment_name: null })
  const guardOptions = [1, 2, 3, 4, 5, 6].map(option)
  const starter = (n: number) => ({ guardId: `g${n}`, lastStartAt: `2026-12-${30 - n}T22:00:00.000Z` })
  const vacant = (mode: 'tile' | 'cell', over: Partial<React.ComponentProps<typeof GuardSlotCell>> = {}) => {
    const el = boxCell({ mode, guardName: null, guardPhone: null, guardOptions, ...over })
    return mode === 'cell' ? inTable(el) : el
  }
  const openVacant = () => { fireEvent.click(screen.getByText('+')); return screen.findByRole('button', { name: 'Save' }) }
  const HEADING = 'Reported here in the last 14 days'
  const block = () => screen.queryByRole('group', { name: HEADING })
  const search = () => screen.getByPlaceholderText('Search guards…')

  // Catches: a guard outside the viewer's list (or resigned: both are absent from guardOptions) being offered, a lost
  // newest-first order, more than five rows, and the block staying up over search results.
  it.each(['tile', 'cell'] as const)('%s: at most 5 pickable guards in the server order, with the last Start, until a search is typed', async (mode) => {
    getRecentStarters.mockResolvedValue([99, 3, 1, 2, 6, 5, 4].map(starter))
    render(vacant(mode))
    expect(getRecentStarters).not.toHaveBeenCalled()
    await openVacant()
    const group = await screen.findByRole('group', { name: HEADING })
    expect(getRecentStarters).toHaveBeenCalledWith('det-1')
    const rows = within(group).getAllByRole('button')
    expect(rows.map((r) => r.textContent?.match(/Guard Number \d+/)?.[0])).toEqual([3, 1, 2, 6, 5].map((n) => `Guard Number ${n}`))
    expect(rows[0]).toHaveTextContent('#1003·Last Start Dec 28, 6:00 AM')
    fireEvent.change(search(), { target: { value: 'Number 4' } })
    expect(block()).toBeNull()
    fireEvent.change(search(), { target: { value: '' } })
    fireEvent.click(within(block()!).getAllByRole('button')[0])
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saveSlot).toHaveBeenCalledWith('det-1', 1, 'Guard Number 3', null, 'g3', expect.anything()))
  })

  // Catches: suggestions offered over a filled post, and a read fired for every filled box opened.
  it('a filled post neither reads nor shows them', async () => {
    getRecentStarters.mockResolvedValue([starter(1)])
    render(boxCell({ guardOptions, employeeId: 'g2' }))
    await openPopover()
    await settleProbes()
    expect(getRecentStarters).not.toHaveBeenCalled()
    expect(block()).toBeNull()
  })

  // Catches: this optional read breaking the picker, or toasting, when it fails.
  it('a failed read shows no block and no toast; the list and search still work', async () => {
    getRecentStarters.mockRejectedValue(redacted())
    render(vacant('cell'))
    await openVacant()
    await waitFor(() => expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'slot-cell:recent'))
    expect(block()).toBeNull()
    expect(toast.error).not.toHaveBeenCalled()
    fireEvent.change(search(), { target: { value: 'Number 4' } })
    expect(screen.getByRole('button', { name: /Guard Number 4/ })).toBeTruthy()
  })

  // Catches: a slow answer from an earlier opening replacing the newer one.
  it('an answer from an earlier opening is dropped', async () => {
    let answerFirst: (rows: unknown) => void = () => {}
    getRecentStarters
      .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve }))
      .mockResolvedValueOnce([starter(2)])
    render(vacant('cell'))
    await openVacant()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await openVacant()
    await screen.findByRole('group', { name: HEADING })
    await act(async () => { answerFirst([starter(1)]) })
    expect(within(block()!).getByRole('button')).toHaveTextContent('Guard Number 2')
  })
})

