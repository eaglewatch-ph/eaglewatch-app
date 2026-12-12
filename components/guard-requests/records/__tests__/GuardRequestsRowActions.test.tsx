import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

// cancelRequest no longer revalidatePaths (it would render the queue twice per
// click), so the row must refresh (probed, useSafeRefresh) itself or the row/sidebar counts
// stay stale after a cancel.

const cancelRequest = vi.fn()
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => cancelRequest(...a) }))

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

vi.mock('@/components/guard-requests/forms/RequestVacationLeaveForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestSwapDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestConsecutiveDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestTransferForm', () => ({ default: () => null }))

import GuardRequestsRowActions from '../GuardRequestsRowActions'

beforeEach(() => {
  cancelRequest.mockReset()
  refresh.mockReset()
  stubPing() // a success repaints through useSafeRefresh: the probe answers first
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function openAndConfirm() {
  render(<GuardRequestsRowActions requestId="req-1" status="pending" isOwner isAdmin={false} />)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel request' }))
}

describe('GuardRequestsRowActions cancel', () => {
  it('refreshes the router after a successful cancel', async () => {
    cancelRequest.mockResolvedValue({ ok: true, data: { id: 'req-1' } })
    await openAndConfirm()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(cancelRequest).toHaveBeenCalledWith({ request_id: 'req-1', reason: null })
  })

  it('does not refresh on a failed cancel and shows the error', async () => {
    cancelRequest.mockResolvedValue({ ok: false, error: 'Already cancelled' })
    await openAndConfirm()
    expect(await screen.findByText('Already cancelled')).toBeTruthy()
    expect(cancelRequest).toHaveBeenCalledOnce()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// Cancelling an approved, materialized request puts the guard back on its store: a store that has since closed is
// refused first (nothing changed) and an admin may restore the guard without a store.
describe('GuardRequestsRowActions cancel — closed store', () => {
  const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
  const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
  const FOLLOW = 'Juan was restored without a store — reassign them.'

  it('refusal: the cancel dialog gives way to one prompt (no error text, no refresh); confirm retries with the flag, then success toast, followUp warning and one refresh', async () => {
    cancelRequest
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: true, data: { id: 'req-1' }, followUp: FOLLOW, restoredWithoutStore: true })
    await openAndConfirm()
    await waitFor(() => expect(screen.getAllByRole('alertdialog')).toHaveLength(1))
    const dlg = await dialog()
    await waitFor(() => expect(dlg).toHaveTextContent('Put the guard back without a store?'))
    expect(dlg).toHaveTextContent(SENTENCE)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(cancelRequest.mock.calls[0][0].confirmClosedStore).toBeUndefined()

    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(cancelRequest).toHaveBeenCalledTimes(2))
    expect(cancelRequest.mock.calls[1][0]).toEqual({ request_id: 'req-1', reason: null, confirmClosedStore: true })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) })))
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('dismissing the prompt runs nothing more', async () => {
    cancelRequest.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    await openAndConfirm()
    await waitFor(() => expect(screen.getAllByRole('alertdialog')).toHaveLength(1))
    await waitFor(async () => expect(await dialog()).toHaveTextContent('Put the guard back without a store?'))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(cancelRequest).toHaveBeenCalledTimes(1)
  })

  it('a non-confirmable refusal (non-admin owner) is one long toast and no prompt', async () => {
    cancelRequest.mockResolvedValue({ ok: false, error: 'Ask an admin to restore it.', storeClosed: { ...closed, canConfirm: false } })
    await openAndConfirm()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Ask an admin to restore it.', { duration: 10000 }))
    expect(screen.queryByText('Put the guard back without a store?')).toBeNull()
  })
})

// A rejected call (network drop, deploy, server crash) shows a fixed sentence — never the error's text — and recovers through the
// connection probe: refresh once the server answers, a connection toast and no refresh while it does not.
describe('GuardRequestsRowActions cancel — rejected call', () => {
  const MSG = 'Cancel failed — check your connection and try again. It may already be cancelled.'
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { ping = stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); toast.error.mockClear(); toast.dismiss.mockClear() })

  it('shows the fixed sentence in the open dialog, unlocks it and repaints once the probe passes', async () => {
    cancelRequest.mockRejectedValue(new Error('Failed to find Server Action "abc123"'))
    await openAndConfirm()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Cancel request' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('with the server unreachable: fixed sentence stays, connection toast shown, NO refresh', async () => {
    ping.setReachable(false)
    cancelRequest.mockRejectedValue(new Error('Failed to find Server Action "abc123"'))
    await openAndConfirm()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeTruthy()
  })
})
