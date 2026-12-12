import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { deferred, nextRedirect, dialog, dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const deleteStoreType = vi.fn()
vi.mock('../actions', () => ({
  addStoreType: vi.fn(),
  updateStoreType: vi.fn(),
  deleteStoreType: (...a: unknown[]) => deleteStoreType(...a),
}))

import StoreTypesTable from '../StoreTypesTable'
import { failedText } from '@/lib/ui/failure-text'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const data = [
  { id: 't1', name: 'Mall Branch', client_id: null },
  { id: 't2', name: 'Drive-Thru', client_id: null },
] as never
const reload = vi.fn()
const realLocation = window.location

const rowDeleteBtn = (name: string) =>
  within(screen.getByText(name).closest('tr')!).getByRole('button', { name: /delete/i })
const openDeleteFor = (name: string) => {
  render(<StoreTypesTable initialData={data} clients={[]} />)
  fireEvent.click(rowDeleteBtn(name))
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, reload } })
  window.confirm = vi.fn(() => true)
  deleteStoreType.mockResolvedValue({ ok: true })
})
afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
})

describe('StoreTypesTable delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('Drive-Thru')
    expect(await dialog()).toHaveTextContent('Delete this store type?')
    expect(await dialog()).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteStoreType).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteStoreType).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('Drive-Thru')).toBeInTheDocument()
  })

  it('Confirm deletes the clicked row only, removes it locally, toasts, and does not reload', async () => {
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Store type deleted'))
    expect(deleteStoreType).toHaveBeenCalledTimes(1)
    expect(deleteStoreType).toHaveBeenCalledWith('t2')
    expect(screen.queryByText('Drive-Thru')).toBeNull()
    expect(screen.getByText('Mall Branch')).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call, row still listed', async () => {
    const d = deferred<{ ok: true }>()
    deleteStoreType.mockReturnValue(d.promise)
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Delete'))
    const pendingBtn = await screen.findByRole('button', { name: 'Deleting…' })
    expect(pendingBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pendingBtn)
    expect(deleteStoreType).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('Drive-Thru')).toBeInTheDocument()
    d.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Store type deleted'))
    await waitFor(() => expect(screen.queryByText('Drive-Thru')).toBeNull())
  })

  it('a returned { error } toasts it, keeps the inline error and the row, closes, and a retry can succeed', async () => {
    const msg = '“Drive-Thru” is still used by 2 stores. Pick another type on those stores first.'
    deleteStoreType.mockResolvedValueOnce({ error: msg })
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    expect(await screen.findByText(msg)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Drive-Thru')).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => rowDeleteBtn('Drive-Thru'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Store type deleted'))
    expect(deleteStoreType).toHaveBeenCalledTimes(2)
    expect(reload).not.toHaveBeenCalled()
  })

  it('a REJECTED call toasts the error, shows it inline, keeps the row, closes, and a retry works', async () => {
    deleteStoreType.mockRejectedValueOnce(new Error('Read-only access'))
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(failedText('Delete')))
    expect(await screen.findByText(failedText('Delete'))).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Drive-Thru')).toBeInTheDocument()

    await clickWhenEnabled(() => rowDeleteBtn('Drive-Thru'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Store type deleted'))
  })

  it('a signed-out rejection toasts and shows the signed-out note, never the error text', async () => {
    deleteStoreType.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    expect(screen.getByText('Drive-Thru')).toBeInTheDocument()
  })

  it('a rejection with no message falls back to a generic one', async () => {
    deleteStoreType.mockRejectedValueOnce('boom')
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(failedText('Delete')))
  })

  it('a NEXT_REDIRECT rejection toasts nothing, sets no inline error, and leaks no rejection', async () => {
    const leaked = vi.fn()
    process.on('unhandledRejection', leaked)
    deleteStoreType.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('Drive-Thru')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    process.off('unhandledRejection', leaked)
    expect(deleteStoreType).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText('NEXT_REDIRECT')).toBeNull()
    expect(leaked).not.toHaveBeenCalled()
  })
})
