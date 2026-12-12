import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { deferred, nextRedirect, dialog, dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const loadWorklist = vi.fn()
vi.mock('../../_shared/slot-linking-actions', () => ({
  loadWorklist: (...a: unknown[]) => loadWorklist(...a),
  linkSlot: vi.fn(),
  linkSlotsBulk: vi.fn(),
  linkTempOut: vi.fn(),
  revalidateManpowerPaths: () => Promise.resolve(),
}))
const clearSlot = vi.fn()
vi.mock('../../_shared/slot-actions', () => ({ clearSlot: (...a: unknown[]) => clearSlot(...a) }))

import UnlinkedSlotsSection from '../UnlinkedSlotsSection'

const slotRow = (det: string, n: number, store: string, typed: string) => ({
  kind: 'slot' as const, rowId: `${det}:${n}`, detachmentId: det, slotNumber: n, tempOutId: null,
  storeName: store, clientName: 'McDo', typedName: typed, rawGuardName: typed, typedPhone: null, tier: 'none' as const, candidates: [],
})
const A = slotRow('detA', 1, 'McDo Alpha', 'Juan Dela Cruz')
const B = slotRow('detB', 2, 'McDo Bravo', 'Pedro Santos')

// A row card is the nearest ancestor of its store name that holds a Clear slot button.
const cardOf = (store: string) => {
  let el: HTMLElement | null = screen.getByText(store)
  while (el && !within(el).queryByRole('button', { name: /^Clear(ing…| slot)$/, hidden: true })) el = el.parentElement
  return el!
}
const rowClearBtn = (store: string) => within(cardOf(store)).getByRole('button', { name: 'Clear slot' })

async function openClearFor(store: string) {
  render(<UnlinkedSlotsSection initialCount={2} autoExpand={false} guardOptions={[]} />)
  fireEvent.click(screen.getByRole('button', { name: /typed guard names? not linked/ }))
  await screen.findByText(store)
  fireEvent.click(rowClearBtn(store))
}

beforeEach(() => {
  vi.clearAllMocks()
  window.confirm = vi.fn(() => true)
  loadWorklist.mockResolvedValue({ rows: [A, B] })
  clearSlot.mockResolvedValue(undefined)
})
afterEach(() => { cleanup() })

describe('UnlinkedSlotsSection Clear slot confirmation', () => {
  it('opens an in-app alertdialog naming the typed guard and store, never window.confirm, and does nothing yet', async () => {
    await openClearFor('McDo Bravo')
    const d = await dialog()
    expect(d).toHaveTextContent('Clear this slot?')
    expect(d).toHaveTextContent('"Pedro Santos" at McDo Bravo becomes a visible vacancy.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(clearSlot).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps the row', async () => {
    await openClearFor('McDo Bravo')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(clearSlot).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('McDo Bravo')).toBeInTheDocument()
  })

  it('Confirm clears the clicked slot only, drops that row locally and toasts', async () => {
    await openClearFor('McDo Bravo')
    fireEvent.click(await dialogBtn('Clear slot'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Slot cleared'))
    expect(clearSlot).toHaveBeenCalledTimes(1)
    expect(clearSlot).toHaveBeenCalledWith('detB', 2, {
      revalidate: false, expect: { name: 'Pedro Santos', phone: null, employeeId: null },
    })
    await waitFor(() => expect(screen.queryByText('McDo Bravo')).toBeNull())
    expect(screen.getByText('McDo Alpha')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: dialog buttons disabled, no second call, row still listed', async () => {
    const d = deferred<void>()
    clearSlot.mockReturnValue(d.promise)
    await openClearFor('McDo Bravo')
    fireEvent.click(await dialogBtn('Clear slot'))
    const pendingBtn = await dialogBtn('Clearing…')
    expect(pendingBtn).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pendingBtn)
    expect(clearSlot).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('McDo Bravo')).toBeInTheDocument()
    d.resolve()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Slot cleared'))
  })

  it('a REJECTED call toasts fixed wording (never the exception text), keeps the inline row error and the row, closes, and a retry works', async () => {
    clearSlot.mockRejectedValueOnce(new Error('Forbidden: this detachment is not in your scope.'))
    await openClearFor('McDo Bravo')
    fireEvent.click(await dialogBtn('Clear slot'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Clear failed — check your connection and try again.'))
    expect(toast.error).not.toHaveBeenCalledWith('Forbidden: this detachment is not in your scope.') // rule S: never the exception's own text
    expect(await screen.findByText('Clear failed — reload and try again.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('McDo Bravo')).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => rowClearBtn('McDo Bravo'))
    await clickWhenEnabled(confirmBtn('Clear slot'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Slot cleared'))
    expect(clearSlot).toHaveBeenCalledTimes(2)
  })

  it('a production-redacted server error (digest, boilerplate message) gets a neutral toast and keeps the inline row error', async () => {
    const boilerplate = 'An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details.'
    clearSlot.mockRejectedValueOnce(Object.assign(new Error(boilerplate), { digest: '1234567890' }))
    await openClearFor('McDo Bravo')
    fireEvent.click(await dialogBtn('Clear slot'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Could not clear this slot — reload and try again.')
    expect(toast.error).not.toHaveBeenCalledWith(boilerplate)
    expect(await screen.findByText('Clear failed — reload and try again.')).toBeInTheDocument()
  })

  it('a rejection with no message gets the same fixed wording', async () => {
    clearSlot.mockRejectedValueOnce('boom')
    await openClearFor('McDo Bravo')
    fireEvent.click(await dialogBtn('Clear slot'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Clear failed — check your connection and try again.'))
  })

  it('a NEXT_REDIRECT rejection toasts nothing, shows no inline error, and leaks no rejection', async () => {
    const leaked = vi.fn()
    process.on('unhandledRejection', leaked)
    clearSlot.mockRejectedValueOnce(nextRedirect())
    await openClearFor('McDo Bravo')
    fireEvent.click(await dialogBtn('Clear slot'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    process.off('unhandledRejection', leaked)
    expect(clearSlot).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText('Clear failed — reload and try again.')).toBeNull()
    expect(leaked).not.toHaveBeenCalled()
  })
})
