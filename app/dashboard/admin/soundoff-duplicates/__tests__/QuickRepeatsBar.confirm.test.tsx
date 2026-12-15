import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deleteQuickRepeats = vi.fn()
vi.mock('../actions', () => ({ deleteQuickRepeats: (...a: unknown[]) => deleteQuickRepeats(...a) }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

import QuickRepeatsBar from '../QuickRepeatsBar'

const trigger = (n = 2) => () => screen.getByRole('button', { name: `Delete the ${n} repeat${n === 1 ? '' : 's'}` })
const openBar = (ids = ['x', 'y']) => {
  const utils = render(<QuickRepeatsBar pairCount={ids.length} deleteIds={ids} />)
  fireEvent.click(trigger(ids.length)())
  return utils
}

beforeEach(() => {
  deleteQuickRepeats.mockResolvedValue({ ok: true, deleted: 2, skipped: 0 })
  window.confirm = vi.fn(() => true)
  stubPing() // the repaint probes /api/public/ping first: the server answers
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('QuickRepeatsBar bulk-delete confirmation', () => {
  it('opens an in-app alertdialog with the count, never window.confirm, and does nothing yet', async () => {
    openBar()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Move 2 repeat sound-offs to Trash?')
    expect(dlg).toHaveTextContent('For each pair sent within a minute, the copy with a photo (then GPS, then the earliest) is kept.')
    expect(dlg).toHaveTextContent('Deleted copies can be restored from Trash.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteQuickRepeats).not.toHaveBeenCalled()
  })

  it('uses the singular for exactly one repeat', async () => {
    openBar(['x'])
    expect(await dialog()).toHaveTextContent('Move 1 repeat sound-off to Trash?')
  })

  it('Cancel runs nothing', async () => {
    openBar()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteQuickRepeats).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Escape closes the dialog and runs nothing', async () => {
    openBar()
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteQuickRepeats).not.toHaveBeenCalled()
  })

  it('Confirm sends exactly the ids the dialog counted, even if the page re-renders with a different plan while it is open', async () => {
    const { rerender } = openBar(['x', 'y'])
    expect(await dialog()).toHaveTextContent('Move 2 repeat sound-offs to Trash?')
    rerender(<QuickRepeatsBar pairCount={1} deleteIds={['z']} />)
    expect(await dialog()).toHaveTextContent('Move 2 repeat sound-offs to Trash?')
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(deleteQuickRepeats).toHaveBeenCalledTimes(1))
    expect(deleteQuickRepeats).toHaveBeenCalledWith({ deleteIds: ['x', 'y'] })
  })

  it('success: shows the completed count inline, refreshes once, closes', async () => {
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    expect(await screen.findByRole('status')).toHaveTextContent('Moved 2 to Trash.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    ['nothing was moved', { deleted: 0, skipped: 2 }, /^Moved 0 to Trash\. 2 skipped/],
    ['only part was moved', { deleted: 1, skipped: 1 }, /^Moved 1 to Trash\. 1 skipped/],
  ])('the message is amber, not the success green, when %s', async (_name, result, text) => {
    deleteQuickRepeats.mockResolvedValue({ ok: true, ...result })
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    const status = await screen.findByText(text)
    expect(status).toHaveClass('text-amber-700')
    expect(status).not.toHaveClass('text-green-700')
  })

  it('the message stays green when every repeat was moved', async () => {
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    expect(await screen.findByRole('status')).toHaveClass('text-green-700')
  })

  it('a partial result reports the COMPLETED count and the skipped count, not the requested count', async () => {
    deleteQuickRepeats.mockResolvedValue({ ok: true, deleted: 1, skipped: 1 })
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Moved 1 to Trash. 1 skipped — they changed since this page loaded, sit in a submitted payroll period, or are on your own record.')
  })

  it('stays pending on a slow server: buttons disabled, no second call, page trigger shows Deleting…', async () => {
    const slow = deferred<unknown>()
    deleteQuickRepeats.mockReturnValue(slow.promise)
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    const pending = await dialogBtn('Moving…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteQuickRepeats).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Deleting…', hidden: true })).toBeDisabled()
    slow.resolve({ ok: true, deleted: 2, skipped: 0 })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned { ok: false } toasts the error, keeps the inline error, closes, no refresh, and a retry works', async () => {
    deleteQuickRepeats.mockResolvedValueOnce({ ok: false, error: 'Super admins only.' })
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Super admins only.'))
    expect(await screen.findByRole('status')).toHaveTextContent('Super admins only.')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(trigger())
    await clickWhenEnabled(confirmBtn('Move to Trash'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(deleteQuickRepeats).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status')).toHaveTextContent('Moved 2 to Trash.')
  })

  it('a rejected call toasts and shows "Could not reach the server", closes, and a retry works', async () => {
    deleteQuickRepeats.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not reach the server — refresh and try again.'))
    expect(await screen.findByRole('status')).toHaveTextContent('Could not reach the server — refresh and try again.')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(trigger())
    await clickWhenEnabled(confirmBtn('Move to Trash'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no inline error, dialog closes, trigger re-enabled', async () => {
    deleteQuickRepeats.mockRejectedValueOnce(nextRedirect())
    openBar()
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(deleteQuickRepeats).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(trigger()()).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })
})
