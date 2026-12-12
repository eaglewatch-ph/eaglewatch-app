import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deleteReport = vi.fn()
vi.mock('../../actions', () => ({
  deleteAccessibilityReport: (...a: unknown[]) => deleteReport(...a),
}))

import DeleteReportForm from '../DeleteReportForm'

const trigger = () => screen.getByRole('button', { name: 'Delete' })
const openDialog = async () => fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))

// Catches the NEXT_REDIRECT the Shape 3b wrapper deliberately rethrows so RedirectBoundary can navigate.
class Boundary extends React.Component<{ onCatch: (e: unknown) => void; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(e: unknown) { this.props.onCatch(e) }
  render() { return this.state.failed ? <p>boundary caught</p> : this.props.children }
}

beforeEach(() => {
  deleteReport.mockResolvedValue({})
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DeleteReportForm confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    render(<DeleteReportForm id="r1" />)
    await openDialog()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this accessibility report?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteReport).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    render(<DeleteReportForm id="r1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteReport).not.toHaveBeenCalled()
  })

  it('Confirm calls the action once with this report id in the form data', async () => {
    render(<DeleteReportForm id="r1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteReport).toHaveBeenCalledTimes(1))
    const [prev, fd] = deleteReport.mock.calls[0] as [unknown, FormData]
    expect(prev).toEqual({})
    expect(fd.get('id')).toBe('r1')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<{ error?: string }>()
    deleteReport.mockReturnValue(slow.promise)
    render(<DeleteReportForm id="r1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteReport).toHaveBeenCalledTimes(1)
    slow.resolve({ error: 'Report not found.' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { error } toasts it, closes, keeps the inline error, and a retry works', async () => {
    deleteReport.mockResolvedValueOnce({ error: 'Report not found.' })
    render(<DeleteReportForm id="r1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Report not found.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Report not found.')).toBeInTheDocument()
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(deleteReport).toHaveBeenCalledTimes(2))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a rejected call becomes a generic error toast + inline error, closes, and a retry works', async () => {
    deleteReport.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DeleteReportForm id="r1" />)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — reload and try again'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Delete failed — reload and try again')).toBeInTheDocument()
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(deleteReport).toHaveBeenCalledTimes(2))
  })

  it('a NEXT_REDIRECT rejection is rethrown for the router (no toast, no inline error)', async () => {
    deleteReport.mockRejectedValueOnce(nextRedirect())
    const caught = vi.fn()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<Boundary onCatch={caught}><DeleteReportForm id="r1" /></Boundary>)
    await openDialog()
    fireEvent.click(await dialogBtn('Delete'))
    await screen.findByText('boundary caught')
    expect(caught).toHaveBeenCalledTimes(1)
    expect((caught.mock.calls[0][0] as { digest?: string }).digest).toMatch(/^NEXT_REDIRECT/)
    expect(toast.error).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
