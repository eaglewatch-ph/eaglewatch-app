// @vitest-environment jsdom
// h34: the Guard Request action dialog (approve / send back / cancel / return to Pending) repaints through useSafeRefresh, never a bare router.refresh():
// ok -> close + one refresh through the ping probe; ok with the server unreachable -> no router.refresh, the connection-lost toast; a returned
// error -> its text inline, no refresh; a rejected call -> the FIXED text (never the caught text) + an action.rejected breadcrumb + one refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { OFFLINE_TOAST_TEXT, useSettleOwedRefresh } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { useState } from 'react'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const flagRequest = vi.fn()
vi.mock('../../actions', () => ({ approveRequest: vi.fn(), flagRequest: (...a: unknown[]) => flagRequest(...a), unflagRequest: vi.fn() }))
const cancelRequest = vi.fn()
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => cancelRequest(...a) }))
vi.mock('@/lib/guard-requests/revert-reassign-actions', () => ({ revertRequestAndReassign: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))

import ActionConfirmDialog from '../ActionConfirmDialog'

const FIXED = 'Send back failed — check your connection and try again. It may already be sent back.'
let ping: ReturnType<typeof stubPing>
const onClose = vi.fn()

beforeEach(() => { refresh.mockReset(); flagRequest.mockReset(); cancelRequest.mockReset(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

function submitFlag() {
  render(<ActionConfirmDialog action="flag" request={{ id: 'req-1', request_type: 'vacation_leave' }} onClose={onClose} />)
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'missing letter' } })
  fireEvent.click(screen.getByRole('button', { name: /^Send/ }))
}

describe('ActionConfirmDialog safe refresh', () => {
  it('ok: closes and refreshes once through the probe', async () => {
    flagRequest.mockResolvedValue({ ok: true })
    submitFlag()
    await expectRefreshed(refresh, 1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh, the connection-lost toast shows', async () => {
    ping.setReachable(false)
    flagRequest.mockResolvedValue({ ok: true })
    submitFlag()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await expectNotRefreshed(refresh)
  })

  it('a returned error shows inline and does not refresh', async () => {
    flagRequest.mockResolvedValue({ ok: false, error: 'Request is no longer pending' })
    submitFlag()
    expect(await screen.findByText('Request is no longer pending')).toBeTruthy()
    await expectNotRefreshed(refresh)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed text (never the caught text), records the breadcrumb and refreshes once', async () => {
    flagRequest.mockRejectedValue(new Error('secret db detail'))
    submitFlag()
    expect(await screen.findByText(FIXED)).toBeTruthy()
    expect(screen.queryByText(/secret db detail/)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-request:flag')
    await expectRefreshed(refresh, 1)
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection is quiet: no text, no breadcrumb, no refresh', async () => {
    flagRequest.mockRejectedValue(nextRedirect())
    submitFlag()
    await waitFor(() => expect(flagRequest).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(refresh)
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(screen.queryByText(FIXED)).toBeNull()
  })
})

const SIGNED_OUT = [
  ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
  ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
] as const

describe('ActionConfirmDialog: a returned refusal settles the refresh an earlier rejection owed', () => {
  it('rejection -> unreachable -> a returned error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    flagRequest.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    submitFlag()
    expect(await screen.findByText(FIXED)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything())) // a refresh is owed
    ping.setReachable(true)
    flagRequest.mockResolvedValueOnce({ ok: false, error: 'Request is no longer pending' })
    await waitFor(() => expect(screen.getByRole('button', { name: /^Send/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }))
    expect(await screen.findByText('Request is no longer pending')).toBeTruthy()
    await expectRefreshed(refresh, 1)
  })

  it('a returned error with nothing owed still refreshes nothing', async () => {
    flagRequest.mockResolvedValue({ ok: false, error: 'Request is no longer pending' })
    submitFlag()
    expect(await screen.findByText('Request is no longer pending')).toBeTruthy()
    await expectNotRefreshed(refresh)
  })

  const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
  function submitCancel() {
    render(<ActionConfirmDialog action="cancel" request={{ id: 'req-1', request_type: 'vacation_leave' }} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
  }

  it('the restore-without-a-store prompt (a returned refusal) runs the owed refresh once', async () => {
    ping.setReachable(false)
    cancelRequest.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    submitCancel()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    ping.setReachable(true)
    cancelRequest.mockResolvedValueOnce({ ok: false, error: 'The store closed on Oct 1.', storeClosed: closed })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel request' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    expect(await screen.findByText('The store closed on Oct 1.')).toBeTruthy()
    await expectRefreshed(refresh, 1)
  })

  it('a store-closed refusal that closes the dialog runs the owed refresh once', async () => {
    ping.setReachable(false)
    cancelRequest.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    submitCancel()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    ping.setReachable(true)
    cancelRequest.mockResolvedValueOnce({ ok: false, error: 'Ask an admin to restore it.', storeClosed: { ...closed, canConfirm: false } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel request' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    await expectRefreshed(refresh, 1)
  })
})

describe('ActionConfirmDialog: signed out keeps the dialog input', () => {
  it.each(SIGNED_OUT)('(%s): the signed-out note, the typed reason stays, no probe, no refresh', async (_n, make) => {
    flagRequest.mockRejectedValue(make())
    submitFlag()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect((screen.getByLabelText(/Reason/) as HTMLTextAreaElement).value).toBe('missing letter')
    await expectNotRefreshed(refresh)
    expect(ping.pings()).toBe(0)
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('ActionConfirmDialog: unmounting mid-probe', () => {
  // The parent closes the dialog (onClose) before the refresh's probe has answered: the instance that owed the refresh is gone, so the hand-off
  // (lib/ui/safe-refresh.ts) must still deliver exactly ONE refresh through the page-level settler, not zero and not two.
  function Settler() { useSettleOwedRefresh(); return null }
  function Parent() {
    const [open, setOpen] = useState(true)
    return (
      <>
        <Settler />
        {open && <ActionConfirmDialog action="flag" request={{ id: 'req-1', request_type: 'vacation_leave' }} onClose={() => setOpen(false)} />}
      </>
    )
  }

  it('ok: the dialog closes at once and the refresh still lands exactly once', async () => {
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a held probe
    flagRequest.mockResolvedValue({ ok: true })
    render(<Parent />)
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'missing letter' } })
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull()) // unmounted while the probe is still in flight
    // The dismounted instance hands its owed refresh to the settler, which refreshes now (its own probe); the held probe then answers and is dropped.
    await expectRefreshed(refresh, 1)
    await act(async () => { answerPing() })
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
