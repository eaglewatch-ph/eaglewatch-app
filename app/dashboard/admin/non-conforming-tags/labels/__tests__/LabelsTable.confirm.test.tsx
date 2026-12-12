import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { deferred, nextRedirect, dialog, dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const { refresh, create, update, del } = vi.hoisted(() => ({ refresh: vi.fn(), create: vi.fn(), update: vi.fn(), del: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('../../actions', () => ({ createLabel: create, updateLabel: update, deleteLabel: del }))

import LabelsTable, { type LabelRow } from '../LabelsTable'

const ROWS: LabelRow[] = [
  { id: 'l1', label: 'No ID', sort_order: 1, active: true, tag_count: 0, locked: false },
  { id: 'l2', label: 'Late', sort_order: 2, active: true, tag_count: 3, locked: false },
]
// A label is an <input defaultValue>, so find its row through the input's value.
const rowOf = (label: string) => screen.getByDisplayValue(label).closest('tr')!
const rowDeleteBtn = (label: string) => within(rowOf(label)).getByRole('button', { name: 'Delete' })
const openDeleteFor = (label: string) => {
  render(<LabelsTable rows={ROWS} canEdit />)
  fireEvent.click(rowDeleteBtn(label))
}

beforeEach(() => {
  stubPing()
  vi.clearAllMocks()
  window.confirm = vi.fn(() => true)
  del.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('LabelsTable delete confirmation', () => {
  it('opens an in-app alertdialog naming the label, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('Late')
    expect(await dialog()).toHaveTextContent('Delete label "Late"?')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(del).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openDeleteFor('Late')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(del).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm deletes the clicked label only, toasts and refreshes once', async () => {
    openDeleteFor('Late')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Label deleted'))
    expect(del).toHaveBeenCalledTimes(1)
    expect(del).toHaveBeenCalledWith('l2')
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const d = deferred<{ ok: true }>()
    del.mockReturnValue(d.promise)
    openDeleteFor('Late')
    fireEvent.click(await dialogBtn('Delete'))
    const pendingBtn = await screen.findByRole('button', { name: 'Deleting…' })
    expect(pendingBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pendingBtn)
    expect(del).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    d.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Label deleted'))
  })

  it('a returned { error } (labels in use) toasts it, keeps the inline error, closes, and a retry can succeed', async () => {
    del.mockResolvedValueOnce({ error: 'Cannot delete: tags reference this label. Disable it instead.' })
    openDeleteFor('Late')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot delete: tags reference this label. Disable it instead.'))
    expect(await screen.findByText('Cannot delete: tags reference this label. Disable it instead.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => rowDeleteBtn('Late'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Label deleted'))
    expect(del).toHaveBeenCalledTimes(2)
  })

  it('a REJECTED call toasts the connection message, keeps the inline one, refreshes once, closes, and a retry works', async () => {
    del.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor('Late')
    fireEvent.click(await dialogBtn('Delete'))
    const msg = 'Delete failed — check your connection and try again.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    expect(await screen.findByText(msg)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()

    await clickWhenEnabled(() => rowDeleteBtn('Late'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Label deleted'))
  })

  it('a NEXT_REDIRECT rejection toasts nothing, sets no inline error, and leaks no rejection', async () => {
    const leaked = vi.fn()
    process.on('unhandledRejection', leaked)
    del.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('Late')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    process.off('unhandledRejection', leaked)
    expect(del).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/check your connection/)).toBeNull()
    expect(leaked).not.toHaveBeenCalled()
  })
})
