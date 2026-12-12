import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing } from '@/__tests__/helpers/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { REVERT_REASSIGN_REJECTED_MESSAGE } from '@/lib/guard-requests/revert-reassign-announce'

// X2 on the Guard Request dialog that morphs into the closed-store prompt: a third button "Reassign to an open store", an
// open-store picker, and ONE server action (revert + assignment order).

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('../../actions', () => ({ approveRequest: vi.fn(), flagRequest: vi.fn(), unflagRequest: vi.fn() }))
const cancelRequest = vi.fn()
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => cancelRequest(...a) }))
const reassignAction = vi.fn()
vi.mock('@/lib/guard-requests/revert-reassign-actions', () => ({ revertRequestAndReassign: (...a: unknown[]) => reassignAction(...a) }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange, searchOpts }: { onChange?: (d: { id: string } | null) => void; searchOpts?: { activeOnly?: boolean } }) => (
    <button type="button" data-active-only={String(searchOpts?.activeOnly)} onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))

import ActionConfirmDialog from '../ActionConfirmDialog'

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'

beforeEach(() => { stubPing() })   // the refresh probes /api/public/ping first (useSafeRefresh)
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals() })

// Mounts a cancel, answers with the closed-store refusal, and waits out the settle window of the morph.
async function morph(onClose = vi.fn()) {
  cancelRequest.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
  render(<ActionConfirmDialog action="cancel" request={{ id: 'req-1', request_type: 'transfer' }} onClose={onClose} />)
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'wrong store' } })
  fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
  await screen.findByText('Put the guard back without a store?')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Reassign to an open store' })).not.toHaveAttribute('aria-disabled'))
  return onClose
}

describe('ActionConfirmDialog cancel, closed store: Reassign to an open store', () => {
  it('the third button is offered on the prompt, and not on the plain cancel dialog', async () => {
    render(<ActionConfirmDialog action="cancel" request={{ id: 'req-1', request_type: 'transfer' }} onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Reassign to an open store' })).toBeNull()
  })

  it('pick a store, confirm: ONE action call (kind cancel, the reason, the store), success toast, close, one refresh; a double click submits once', async () => {
    let finish!: (v: unknown) => void
    reassignAction.mockImplementation(() => new Promise((res) => { finish = res }))
    const onClose = await morph()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    expect(screen.getByText('Reassign to an open store?')).toBeTruthy()
    expect(screen.getByText('pick Open Mall')).toHaveAttribute('data-active-only', 'true')
    expect(screen.getByRole('button', { name: 'Put back and reassign' })).toBeDisabled()
    fireEvent.click(screen.getByText('pick Open Mall'))
    const confirm = screen.getByRole('button', { name: 'Put back and reassign' })
    expect(confirm).toBeEnabled()
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(await screen.findByRole('button', { name: 'Reassigning…' })).toBeDisabled()
    finish({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(reassignAction).toHaveBeenCalledTimes(1)
    expect(reassignAction).toHaveBeenCalledWith({ request_id: 'req-1', kind: 'cancel', reason: 'wrong store', detachmentId: 'd-open' })
    expect(toast.success).toHaveBeenCalledWith('Reverted and reassigned to Open Mall.')
    expect(cancelRequest).toHaveBeenCalledTimes(1) // only the first (refused) probe call, never a second plain cancel
  })

  it('R2-B1: the kept-movement warning from step (a) is toasted next to the "reassigned" success AND next to a guard_changed answer', async () => {
    const KEPT = "The request was cancelled, and the guard's record was restored, but the guard movement is still on the list and has to be deleted by hand."
    for (const answer of [
      { ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.', revertWarning: KEPT },
      { ok: true, outcome: 'guard_changed', message: 'Reverted, but the guard changed since the undo, so nothing was reassigned.', revertWarning: KEPT },
    ]) {
      reassignAction.mockResolvedValue(answer)
      const onClose = await morph()
      fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
      fireEvent.click(screen.getByText('pick Open Mall'))
      fireEvent.click(screen.getByRole('button', { name: 'Put back and reassign' }))
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
      expect(toast.warning).toHaveBeenCalledWith(KEPT, expect.anything())
      expect(toast.warning).toHaveBeenCalledTimes(answer.outcome === 'reassigned' ? 1 : 2) // guard_changed adds its own message toast
      vi.clearAllMocks()
      cleanup()
    }
  })

  it('a store-less outcome toasts the server sentence with the anomaly link, and still closes and refreshes (the revert committed)', async () => {
    reassignAction.mockResolvedValue({
      ok: true, outcome: 'store_less', message: 'Reverted; the guard has no store yet: x.',
      link: { label: 'Open the list', href: '/dashboard/admin/anomalies/active-guards-no-store' },
    })
    const onClose = await morph()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    fireEvent.click(screen.getByText('pick Open Mall'))
    fireEvent.click(screen.getByRole('button', { name: 'Put back and reassign' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(toast.warning).toHaveBeenCalledWith('Reverted; the guard has no store yet: x.', expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('(a) refused (nothing changed): error toast, the dialog stays open, no refresh', async () => {
    reassignAction.mockResolvedValue({ ok: false, error: 'Busy, try again.' })
    const onClose = await morph()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    fireEvent.click(screen.getByText('pick Open Mall'))
    fireEvent.click(screen.getByRole('button', { name: 'Put back and reassign' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Busy, try again.', expect.anything()))
    expect(onClose).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  // #2435. Failure caught: in enforce the Reassign shortcut re-asked the licence block with no reason and the licence flag was dropped, so the editor
  // got the licence sentence as a toast and no reason box (a dead end).
  it('#2435: a licence refusal of the Reassign opens the licence reason box (no error toast); the reason retries the Reassign for the SAME store', async () => {
    const lic = { unprovable: true, state: 'expired', date: '2026-01-01', canOverride: true }
    reassignAction
      .mockResolvedValueOnce({ ok: false, error: 'The licence cannot be proven.', licenceBlocked: lic })
      .mockResolvedValueOnce({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    const onClose = await morph()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    fireEvent.click(screen.getByText('pick Open Mall'))
    fireEvent.click(screen.getByRole('button', { name: 'Put back and reassign' }))
    const box = await screen.findByLabelText(/Reason for override/)
    expect(toast.error).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.change(box, { target: { value: 'approved by ops' } })
    fireEvent.click(screen.getByRole('button', { name: 'Complete with this reason' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(reassignAction).toHaveBeenCalledTimes(2)
    expect(reassignAction.mock.calls[1][0]).toEqual({ request_id: 'req-1', kind: 'cancel', reason: 'wrong store', detachmentId: 'd-open', licenceOverrideReason: 'approved by ops' })
    expect(cancelRequest).toHaveBeenCalledTimes(1) // the retry is the Reassign, never a plain cancel
    expect(toast.success).toHaveBeenCalledWith('Reverted and reassigned to Open Mall.')
  })

  // #2435. Failure caught: licence step first, then the store closes: Reassign did not pass the reason the editor already typed (asked twice, or refused).
  it('#2435: a licence reason already given rides the Reassign (the editor is not asked twice)', async () => {
    const lic = { unprovable: true, state: 'expired', date: '2026-01-01', canOverride: true }
    cancelRequest
      .mockResolvedValueOnce({ ok: false, error: 'The licence cannot be proven.', licenceBlocked: lic })
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
    reassignAction.mockResolvedValue({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    const onClose = vi.fn()
    render(<ActionConfirmDialog action="cancel" request={{ id: 'req-1', request_type: 'transfer' }} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    fireEvent.change(await screen.findByLabelText(/Reason for override/), { target: { value: 'approved by ops' } })
    fireEvent.click(screen.getByRole('button', { name: 'Complete with this reason' }))
    await screen.findByText('Put the guard back without a store?')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reassign to an open store' })).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    fireEvent.click(screen.getByText('pick Open Mall'))
    fireEvent.click(screen.getByRole('button', { name: 'Put back and reassign' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(reassignAction.mock.calls[0][0]).toEqual({ request_id: 'req-1', kind: 'cancel', reason: null, detachmentId: 'd-open', licenceOverrideReason: 'approved by ops' })
  })

  it('a rejected action shows the shared rejected wording inline, one breadcrumb, one refresh, never the exception', async () => {
    reassignAction.mockRejectedValue(new Error('pg: secret detail'))
    const onClose = await morph()
    vi.mocked(addBreadcrumbLazy).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    fireEvent.click(screen.getByText('pick Open Mall'))
    fireEvent.click(screen.getByRole('button', { name: 'Put back and reassign' }))
    expect(await screen.findByText(REVERT_REASSIGN_REJECTED_MESSAGE)).toBeTruthy()
    expect(document.body.textContent).not.toContain('secret detail')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the revert step may have committed
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-request:revert-reassign')
    expect(onClose).not.toHaveBeenCalled() // the dialog stays open
  })

  it('a redirect error is not swallowed as a rejection: no rejected message, no breadcrumb, no refresh', async () => {
    reassignAction.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    await morph()
    vi.mocked(addBreadcrumbLazy).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    fireEvent.click(screen.getByText('pick Open Mall'))
    fireEvent.click(screen.getByRole('button', { name: 'Put back and reassign' }))
    await waitFor(() => expect(reassignAction).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Put back and reassign' })).toBeEnabled())
    expect(screen.queryByText(REVERT_REASSIGN_REJECTED_MESSAGE)).toBeNull()
    expect(document.body.textContent).not.toContain('could not confirm')
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Back returns to the first choice; Escape and Cancel run nothing', async () => {
    const u = userEvent.setup()
    const onClose = await morph()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('Put the guard back without a store?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    await u.keyboard('{Escape}')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(reassignAction).not.toHaveBeenCalled()
    expect(cancelRequest).toHaveBeenCalledTimes(1)
  })

  it('Escape is inert during the settle window right after the morph', async () => {
    const u = userEvent.setup()
    cancelRequest.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    const onClose = vi.fn()
    render(<ActionConfirmDialog action="cancel" request={{ id: 'req-1', request_type: 'transfer' }} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    await screen.findByText('Put the guard back without a store?')
    expect(screen.getByRole('button', { name: 'Reassign to an open store' })).toHaveAttribute('aria-disabled', 'true')
    await u.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign to an open store' }))
    expect(screen.getByText('Put the guard back without a store?')).toBeTruthy() // the click did nothing
  })
})
