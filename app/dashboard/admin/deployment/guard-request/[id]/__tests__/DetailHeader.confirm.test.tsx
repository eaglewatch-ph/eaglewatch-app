import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const materializeNow = vi.fn()
vi.mock('../../actions', () => ({
  materializeNow: (...a: unknown[]) => materializeNow(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const MATERIALIZE_REJECTED = 'Start failed — check your connection and try again. It may already be started.'
vi.mock('../ActionConfirmDialog', () => ({ default: () => null }))
vi.mock('@/components/nav/BackLink', () => ({ BackLink: () => null }))

import DetailHeader from '../DetailHeader'

const REQUEST = {
  id: 'req-1', request_type: 'vacation_leave', status: 'approved',
  request_letter_url: null, proof_ticket_url: null, detachment_id: 'd1',
  employees: { full_name: 'Juan Dela Cruz', guard_code: 'G1' }, detachments: { name: 'Det', area: 'A' },
}
const renderHeader = (over: Partial<{ canEdit: boolean; canMaterialize: boolean }> = {}) =>
  render(<DetailHeader request={REQUEST} initialAction={null} canEdit canMaterialize {...over} />)
const trigger = () => screen.getByRole('button', { name: /Start now/ })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  materializeNow.mockResolvedValue({ ok: true, data: {} })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('DetailHeader start-now confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    renderHeader()
    fireEvent.click(trigger())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Start this request now?')
    expect(dlg).toHaveTextContent(
      'This changes the guard’s status and creates a movement record. Normally the overnight job does this at midnight PHT.',
    )
    expect(window.confirm).not.toHaveBeenCalled()
    expect(materializeNow).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(materializeNow).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a read-only viewer (canEdit false) never opens the dialog', async () => {
    renderHeader({ canEdit: false })
    // The button sits in a disabled fieldset; the handler's own fail-closed guard is the backstop.
    fireEvent.click(trigger())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(materializeNow).not.toHaveBeenCalled()
  })

  it('Confirm starts this request once, toasts and refreshes', async () => {
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Request started'))
    expect(materializeNow).toHaveBeenCalledTimes(1)
    expect(materializeNow).toHaveBeenCalledWith({ request_id: 'req-1' })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<{ ok: true }>()
    materializeNow.mockReturnValue(slow.promise)
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    const pending = await dialogBtn('Starting…')
    expect(pending).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(materializeNow).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned { ok: false } toasts the error (no alert), closes, does not refresh, and a retry works', async () => {
    materializeNow.mockResolvedValueOnce({ ok: false, error: 'Request is not approved' })
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Request is not approved'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Start request'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Request started'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned { ok: false } without a message falls back to the old text', async () => {
    materializeNow.mockResolvedValueOnce({ ok: false })
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not start the request'))
  })

  it('a rejected call (e.g. requireAdmin throwing) toasts the fixed sentence (never the caught text), records it, re-reads once, closes, and a retry works', async () => {
    materializeNow.mockRejectedValueOnce(new Error('Admin access required'))
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MATERIALIZE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Admin access required'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'guard-request:materialize')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the rejection's one re-read
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Start request'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2)) // + the retry's success refresh
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast is shown, the fixed failure text was shown', async () => {
    ping.setReachable(false)
    materializeNow.mockRejectedValueOnce(new Error('Admin access required'))
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MATERIALIZE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    materializeNow.mockRejectedValueOnce('boom')
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MATERIALIZE_REJECTED))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no refresh', async () => {
    materializeNow.mockRejectedValueOnce(nextRedirect())
    renderHeader()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Start request'))
    await waitFor(() => expect(materializeNow).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('DetailHeader main action by status', () => {
  const headerFor = (status: string, over: Partial<{ canEdit: boolean; canMaterialize: boolean }> = {}) =>
    render(<DetailHeader request={{ ...REQUEST, status }} initialAction={null} canEdit canMaterialize={false} {...over} />)
  const mainButtons = () => screen.queryAllByRole('button').map((b) => b.textContent)

  it('the guard name is the page h1', () => {
    // The page had no heading at all, so a screen reader had nothing to land on.
    headerFor('pending')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Juan Dela Cruz')
  })

  it('Pending: Approve is the one main action; Flagged: Return to Pending (never Approve)', () => {
    // A flagged request showing Approve would skip the supervisor's revision.
    headerFor('pending')
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()
    cleanup()
    headerFor('flagged')
    expect(screen.getByRole('button', { name: 'Return to Pending' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
  })

  it('Approved and not due, and Cancelled: no main action', () => {
    headerFor('approved')
    expect(screen.queryByRole('button', { name: /Start now|Approve|Return to Pending/ })).toBeNull()
    cleanup()
    headerFor('cancelled')
    expect(mainButtons()).toEqual([])
  })

  it('deny: a read-only viewer sees the main action disabled', () => {
    headerFor('pending', { canEdit: false })
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByText('Read-only access for your classification.')).toBeInTheDocument()
  })
})
