import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh }) }))
const deleteGuardSoundoff = vi.fn()
vi.mock('../actions', () => ({
  deleteGuardSoundoff: (...a: unknown[]) => deleteGuardSoundoff(...a),
}))

import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import DeleteSoundoffButton from '../DeleteSoundoffButton'

const trigger = () => screen.getByRole('button', { name: /^(Delete|Deleting…)$/ })
const openFor = (id: string) => {
  render(
    <>
      <DeleteSoundoffButton id="row-a" />
      <DeleteSoundoffButton id="row-b" />
    </>,
  )
  fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[id === 'row-a' ? 0 : 1])
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  // success arrives as a redirect rejection: deleteGuardSoundoff never returns
  deleteGuardSoundoff.mockRejectedValue(nextRedirect())
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('DeleteSoundoffButton delete confirmation', () => {
  it('opens an in-app alertdialog (Trash copy), never window.confirm, and does nothing yet', async () => {
    openFor('row-a')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this sound-off?')
    expect(dlg).toHaveTextContent('It moves to Trash — a super-admin can restore it.')
    expect(dlg).not.toHaveTextContent('cannot be undone')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteGuardSoundoff).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openFor('row-a')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteGuardSoundoff).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('Confirm deletes the clicked row (B, not A) once; the success redirect stays quiet and the dialog closes', async () => {
    openFor('row-b')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteGuardSoundoff).toHaveBeenCalledTimes(1))
    expect(deleteGuardSoundoff).toHaveBeenCalledWith('row-b')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call, Escape ignored', async () => {
    const slow = deferred<never>()
    deleteGuardSoundoff.mockReturnValueOnce(slow.promise)
    openFor('row-a')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(deleteGuardSoundoff).toHaveBeenCalledTimes(1)
    slow.reject(nextRedirect())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    deleteGuardSoundoff.mockRejectedValueOnce(new Error('You do not have permission to delete this sound-off.'))
    openFor('row-a')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('You do not have permission to delete this sound-off.')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-soundoff:delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    await clickWhenEnabled(() => screen.getAllByRole('button', { name: 'Delete' })[0])
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(deleteGuardSoundoff).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a rejected call with the server unreachable (h34): the fixed sentence shows, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    deleteGuardSoundoff.mockRejectedValueOnce(new Error('boom'))
    openFor('row-a')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a production-redacted server error (digest, no real message) gets the same fixed sentence and a refresh (it may have thrown after the write)', async () => {
    deleteGuardSoundoff.mockRejectedValueOnce(Object.assign(
      new Error('An error occurred in the Server Components render. The specific message is omitted in production builds.'),
      { digest: '1234567890' }))
    openFor('row-a')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    deleteGuardSoundoff.mockRejectedValueOnce('boom')
    openFor('row-a')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })
})
