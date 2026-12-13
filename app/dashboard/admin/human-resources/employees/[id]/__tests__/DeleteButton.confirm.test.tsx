import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import DeleteButton, { DELETE_REDACTED_TEXT } from '../DeleteButton'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const action = vi.fn()
const trigger = () => screen.getByRole('button', { name: 'Delete employee' })
const open = async () => {
  render(<DeleteButton action={action} name="Test Guard" />)
  fireEvent.click(trigger())
  await dialog()
}

// deleteEmployee redirects to the list on success: from the client that is a REJECTION carrying a
// NEXT_REDIRECT digest, so the realistic "success" is a quiet rejection, not a resolve.
beforeEach(() => {
  action.mockRejectedValue(nextRedirect())
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('Employee DeleteButton confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    await open()
    const dlg = screen.getByRole('alertdialog')
    // Failure: a bare "Delete this employee?" lets an admin who opened the wrong record confirm without noticing who goes.
    expect(dlg).toHaveTextContent('Delete Test Guard?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and re-enables the trigger', async () => {
    await open()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(trigger()).toBeEnabled()
  })

  it('Confirm calls the bound action once; the redirect rejection is quiet (no toast) and the dialog closes', async () => {
    await open()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: trigger and dialog buttons disabled, no second call', async () => {
    const slow = deferred<void>()
    action.mockReturnValue(slow.promise)
    await open()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(within(await dialog()).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(action).toHaveBeenCalledTimes(1)
    slow.reject(nextRedirect())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a client-side rejection (Failed to fetch) toasts fixed wording, never the exception text; closes, and a retry works', async () => {
    action.mockRejectedValueOnce(new Error('Failed to fetch'))
    await open()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to fetch') // rule S: never the exception's own text
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a production-redacted server error (digest, boilerplate message) gets a neutral toast, not the boilerplate', async () => {
    const boilerplate = 'An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details.'
    action.mockRejectedValueOnce(Object.assign(new Error(boilerplate), { digest: '1234567890' }))
    await open()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(DELETE_REDACTED_TEXT)
    expect(toast.error).not.toHaveBeenCalledWith(boilerplate)
    expect(DELETE_REDACTED_TEXT).not.toMatch(/reload/i)
  })

  it('a signed-out rejection toasts the signed-out note, not the retry wording', async () => {
    action.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    await open()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a rejection with no message gets the same fixed wording', async () => {
    action.mockRejectedValueOnce('boom')
    await open()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again.'))
  })
})
