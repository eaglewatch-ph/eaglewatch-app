import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { deferred, nextRedirect, dialog, dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'

const addTempOut = vi.fn()
const updateTempOut = vi.fn()
const deleteTempOut = vi.fn()
vi.mock('../temp-out-actions', () => ({
  addTempOut: (...a: unknown[]) => addTempOut(...a),
  updateTempOut: (...a: unknown[]) => updateTempOut(...a),
  deleteTempOut: (...a: unknown[]) => deleteTempOut(...a),
}))

const routerRefresh = vi.fn()
const MAYBE_DELETED = 'Delete failed — check your connection and try again. It may already be deleted.'
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }) }))

import TempOutSection from '../TempOutSection'

const rows = [
  { id: 'to-1', detachment_id: 'd1', guard_name: 'Alice Cruz', guard_phone: '0917', reason: 'VL', branch_name: 'Branch One' },
  { id: 'to-2', detachment_id: 'd2', guard_name: 'Bob Reyes', guard_phone: '0918', reason: 'Borrowed', branch_name: 'Branch Two' },
]
const stores = [
  { id: 'd1', name: 'Branch One', sa_name_raw: 'SA One' },
  { id: 'd2', name: 'Branch Two', sa_name_raw: 'SA Two' },
]

const rowOf = (branch: string) => screen.getByText(branch).closest('tr')!
// Click Edit on a branch's row, then Delete inside the edit row that replaces it.
const openDeleteFor = (branch: string) => {
  render(<TempOutSection rows={rows} stores={stores} />)
  fireEvent.click(within(rowOf(branch)).getByRole('button', { name: 'Edit' }))
  fireEvent.click(within(rowOf(branch)).getByRole('button', { name: 'Delete' }))
}
const editRowDeleteBtn = (branch: string) => within(rowOf(branch)).getByRole('button', { name: 'Delete' })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing()
  window.confirm = vi.fn(() => true)
  deleteTempOut.mockResolvedValue(undefined)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('TempOutSection delete confirmation', () => {
  it('opens an in-app alertdialog naming the guard, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('Branch Two')
    expect(await dialog()).toHaveTextContent('Delete temp-out entry for Bob Reyes?')
    expect(await dialog()).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteTempOut).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing, keeps the edit row open and keeps what was typed in it', async () => {
    render(<TempOutSection rows={rows} stores={stores} />)
    fireEvent.click(within(rowOf('Branch Two')).getByRole('button', { name: 'Edit' }))
    const nameInput = screen.getByDisplayValue('Bob Reyes')
    fireEvent.change(nameInput, { target: { value: 'Robert Reyes' } })
    fireEvent.click(editRowDeleteBtn('Branch Two'))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteTempOut).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('Robert Reyes')).toBeInTheDocument()
    expect(editRowDeleteBtn('Branch Two')).toBeEnabled()
  })

  it('Confirm deletes the edited row only, toasts, and closes the edit row', async () => {
    openDeleteFor('Branch Two')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Temp-out entry deleted'))
    expect(deleteTempOut).toHaveBeenCalledTimes(1)
    expect(deleteTempOut).toHaveBeenCalledWith('to-2')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByDisplayValue('Bob Reyes')).toBeNull() // edit row closed
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(2)
  })

  it('stays pending on a slow server: buttons disabled, no second call, edit row still open', async () => {
    const d = deferred<void>()
    deleteTempOut.mockReturnValue(d.promise)
    openDeleteFor('Branch Two')
    fireEvent.click(await dialogBtn('Delete'))
    const pendingBtn = await screen.findByRole('button', { name: 'Deleting…' })
    expect(pendingBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pendingBtn)
    expect(deleteTempOut).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('Bob Reyes')).toBeInTheDocument()
    d.resolve()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Temp-out entry deleted'))
  })

  it('a REJECTED call (e.g. Failed to fetch) toasts the maybe-deleted sentence, never the exception text; re-reads once; keeps the edit row open, closes, and a retry works', async () => {
    deleteTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openDeleteFor('Branch Two')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_DELETED))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to fetch') // rule S: never the exception's own text
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1)) // the rows come from props: one authoritative re-read
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('Bob Reyes')).toBeInTheDocument() // still editing: the row stays open for a retry

    await clickWhenEnabled(() => editRowDeleteBtn('Branch Two'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Temp-out entry deleted'))
    expect(deleteTempOut).toHaveBeenCalledTimes(2)
  })

  it('a REJECTED delete with the server unreachable: no refresh, the connection toast shows, the edit row stays', async () => {
    ping.setReachable(false)
    deleteTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openDeleteFor('Branch Two')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_DELETED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('Bob Reyes')).toBeInTheDocument()
  })

  it('a production-redacted server error (digest, boilerplate message) gets the maybe-deleted sentence, not the boilerplate, and re-reads once', async () => {
    const boilerplate = 'An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details.'
    deleteTempOut.mockRejectedValueOnce(Object.assign(new Error(boilerplate), { digest: '1234567890' }))
    openDeleteFor('Branch Two')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(MAYBE_DELETED)
    expect(toast.error).not.toHaveBeenCalledWith(boilerplate)
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message gets the same fixed wording', async () => {
    deleteTempOut.mockRejectedValueOnce('boom')
    openDeleteFor('Branch Two')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_DELETED))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and leaks no rejection', async () => {
    const leaked = vi.fn()
    process.on('unhandledRejection', leaked)
    deleteTempOut.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('Branch Two')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    process.off('unhandledRejection', leaked)
    expect(deleteTempOut).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(leaked).not.toHaveBeenCalled()
  })
})
