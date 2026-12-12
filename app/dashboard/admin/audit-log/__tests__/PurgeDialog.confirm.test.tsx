import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const purge = vi.fn()
vi.mock('../purge-actions', () => ({ purgeAuditLogOlderThan: (...a: unknown[]) => purge(...a) }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import PurgeDialog from '../PurgeDialog'

const DATE = '2026-01-01'
const panelDelete = () => screen.getByRole('button', { name: 'Delete…' })
// Opens the inline panel, picks a date and clicks its Delete… button (which now opens the dialog).
async function openDialog(date = DATE) {
  render(<PurgeDialog />)
  fireEvent.click(screen.getByRole('button', { name: 'Purge old rows…' }))
  fireEvent.change(document.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: date } })
  fireEvent.click(panelDelete())
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  purge.mockResolvedValue({ ok: true, deleted: 3 })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('PurgeDialog confirmation', () => {
  it('opens an in-app alertdialog naming the cutoff date, never window.confirm, and does nothing yet', async () => {
    await openDialog()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent(`Permanently delete all audit log rows before ${DATE}?`)
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(purge).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and leaves the panel and its date in place', async () => {
    await openDialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(purge).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect((document.querySelector('input[type="date"]') as HTMLInputElement).value).toBe(DATE)
    expect(panelDelete()).toBeEnabled()
  })

  it('Confirm purges once with the chosen date, toasts the completed count and shows the inline message', async () => {
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 3 rows'))
    expect(purge).toHaveBeenCalledTimes(1)
    expect(purge).toHaveBeenCalledWith(DATE)
    expect(screen.getByText('Deleted 3 rows.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('singular count reads "1 row"', async () => {
    purge.mockResolvedValue({ ok: true, deleted: 1 })
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 1 row'))
  })

  it('zero deleted is an info toast naming the date, not a success toast', async () => {
    purge.mockResolvedValue({ ok: true, deleted: 0 })
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(`No rows before ${DATE}`))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('Deleted 0 rows.')).toBeInTheDocument()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    purge.mockReturnValue(slow.promise)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(within(await dialog()).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(purge).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, deleted: 2 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 2 rows'))
  })

  it('a returned { ok: false } toasts the error, keeps the inline message, closes, and a retry works', async () => {
    purge.mockResolvedValueOnce({ ok: false, error: 'Forbidden — Super Admin only' })
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Forbidden — Super Admin only'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Forbidden — Super Admin only')).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(panelDelete)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 3 rows'))
    expect(purge).toHaveBeenCalledTimes(2)
  })

  it('a rejected call toasts the connection message, closes, repaints once, and a retry works', async () => {
    const MSG = 'Purge failed — check your connection and try again. The rows may already be deleted.'
    purge.mockRejectedValueOnce(new Error('socket hang up'))
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MSG))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('socket hang up'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(MSG)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(panelDelete)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deleted 3 rows'))
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast shows, the failure text stays', async () => {
    const MSG = 'Purge failed — check your connection and try again. The rows may already be deleted.'
    ping.setReachable(false)
    purge.mockRejectedValueOnce(new Error('socket hang up'))
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MSG))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeInTheDocument()
  })

  it('a returned { ok: false } after an unreachable rejection still runs the owed refresh (the first purge may have committed)', async () => {
    ping.setReachable(false)
    purge.mockRejectedValueOnce(new Error('socket hang up'))
    purge.mockResolvedValueOnce({ ok: false, error: 'Forbidden — Super Admin only' })
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await clickWhenEnabled(panelDelete)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Forbidden — Super Admin only'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no error message, no refresh', async () => {
    purge.mockRejectedValueOnce(nextRedirect())
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(purge).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/Purge failed/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })
})
