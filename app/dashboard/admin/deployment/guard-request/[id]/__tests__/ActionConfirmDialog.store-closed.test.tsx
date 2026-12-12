import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('../../actions', () => ({ approveRequest: vi.fn(), flagRequest: vi.fn(), unflagRequest: vi.fn() }))
const cancelRequest = vi.fn()
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: (...a: unknown[]) => cancelRequest(...a) }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))

import ActionConfirmDialog from '../ActionConfirmDialog'
import { QUEUE_ADVANCE_SETTLE_MS } from '@/components/movements/StoreClosedRevertDialog'

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
const FOLLOW = 'Juan was restored without a store — reassign them.'

beforeEach(() => {
  cancelRequest.mockReset()   // clearAllMocks keeps queued once-values: a test that failed early would hand its unused answers to the next one
  stubPing()
})   // the refresh probes /api/public/ping first (useSafeRefresh)
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); vi.unstubAllGlobals() })

const mount = (onClose = vi.fn()) => {
  render(<ActionConfirmDialog action="cancel" request={{ id: 'req-1', request_type: 'vacation_leave' }} onClose={onClose} />)
  return onClose
}

describe('ActionConfirmDialog cancel — closed store', () => {
  it('the SAME dialog morphs into the prompt; confirm re-invokes with confirmClosedStore: true, then success toast, followUp warning, close and refresh', async () => {
    cancelRequest
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: true, data: { id: 'req-1' }, followUp: FOLLOW, restoredWithoutStore: true })
    const onClose = mount()
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'duplicate' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    expect(await screen.findByText('Put the guard back without a store?')).toBeTruthy()
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(screen.getByText(SENTENCE)).toBeTruthy()
    expect(screen.queryByLabelText(/Reason/)).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(cancelRequest.mock.calls[0][0]).toEqual({ request_id: 'req-1', reason: 'duplicate' })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore without a store' })).not.toHaveAttribute('aria-disabled'))   // the settle window
    fireEvent.click(screen.getByRole('button', { name: 'Restore without a store' }))
    await waitFor(() => expect(cancelRequest).toHaveBeenCalledTimes(2))
    expect(cancelRequest.mock.calls[1][0]).toEqual({ request_id: 'req-1', reason: 'duplicate', confirmClosedStore: true })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) })))
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    expect(onClose).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Cancel on the prompt closes without a second call', async () => {
    cancelRequest.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    const onClose = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    await screen.findByText('Put the guard back without a store?')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).not.toHaveAttribute('aria-disabled'))   // the settle window
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(cancelRequest).toHaveBeenCalledTimes(1)
  })

  it('a non-confirmable refusal: one long toast, the dialog closes, no prompt', async () => {
    cancelRequest.mockResolvedValue({ ok: false, error: 'Ask an admin to restore it.', storeClosed: { ...closed, canConfirm: false } })
    const onClose = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Ask an admin to restore it.', { duration: 10000 }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Put the guard back without a store?')).toBeNull()
  })

  it('an ordinary failure still shows inline and stays on the normal dialog', async () => {
    cancelRequest.mockResolvedValue({ ok: false, error: 'Already cancelled' })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    expect(await screen.findByText('Already cancelled')).toBeTruthy()
    expect(screen.getByText('Cancel this request?')).toBeTruthy()
  })
})

// R6-F1: the dialog that morphs into the prompt keeps its focused, just-pressed button. Input that outlives the round trip (a second
// click, a second Enter, a held Enter) must not reach the restore write: focus moves to Cancel, both buttons are inert for
// QUEUE_ADVANCE_SETTLE_MS, and auto-repeat Enter / Space / Escape never act.
describe('ActionConfirmDialog cancel — input boundary at the morph (R6-F1)', () => {
  const morph = async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    cancelRequest.mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
    const onClose = mount()
    const press = screen.getByRole('button', { name: 'Cancel request' })
    press.focus()                                              // a click / Enter leaves focus on the pressed button
    fireEvent.click(press)
    await screen.findByText('Put the guard back without a store?')
    await screen.findByRole('button', { name: 'Restore without a store' })   // past "Restoring…": the round trip has ended
    return onClose
  }
  const settle = () => act(async () => { vi.advanceTimersByTime(QUEUE_ADVANCE_SETTLE_MS + 1) })
  const confirmBtn = () => screen.getByRole('button', { name: 'Restore without a store' })

  it('a click on the confirm button right after the morph does not send confirmClosedStore; after the settle window it does', async () => {
    await morph()
    cancelRequest.mockResolvedValueOnce({ ok: true, data: { id: 'req-1' }, restoredWithoutStore: true })
    expect(confirmBtn()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(confirmBtn())
    fireEvent.click(confirmBtn())
    await act(async () => { await Promise.resolve() })
    expect(cancelRequest).toHaveBeenCalledTimes(1)
    await settle()
    expect(confirmBtn()).not.toHaveAttribute('aria-disabled')
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(cancelRequest).toHaveBeenCalledTimes(2))
    expect(cancelRequest.mock.calls[1][0]).toEqual({ request_id: 'req-1', reason: null, confirmClosedStore: true })
  })

  it('Cancel is inert during the window too (a stray click does not dismiss the prompt unread)', async () => {
    const onClose = await morph()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await act(async () => { await Promise.resolve() })
    expect(onClose).not.toHaveBeenCalled()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('a repeated (held) Enter / Space on either button is default-prevented, during and after the window; a fresh Enter is not', async () => {
    await morph()
    for (let round = 0; round < 2; round++) {
      for (const btn of [confirmBtn(), screen.getByRole('button', { name: 'Cancel' })]) {
        // fireEvent returns false when the keydown was default-prevented (a browser would then not click the button).
        expect(fireEvent.keyDown(btn, { key: 'Enter', repeat: true })).toBe(false)
        expect(fireEvent.keyDown(btn, { key: ' ', repeat: true })).toBe(false)
        expect(fireEvent.keyDown(btn, { key: 'Enter' })).toBe(true)
        expect(fireEvent.keyDown(btn, { key: 'ArrowDown', repeat: true })).toBe(true)
      }
      await settle()
    }
    expect(cancelRequest).toHaveBeenCalledTimes(1)
  })

  it('focus lands on Cancel when the prompt appears', async () => {
    await morph()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' })))
  })

  it('Escape is ignored during the window and when repeated; a fresh Escape after the window closes the prompt', async () => {
    const onClose = await morph()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await act(async () => { await Promise.resolve() })
    expect(onClose).not.toHaveBeenCalled()
    await settle()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', repeat: true })
    await act(async () => { await Promise.resolve() })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })
})

// R1-B3. Failure caught: a closed-store confirmation followed by a licence refusal left restorePrompt set, so the licence step's reason box never
// rendered and every confirm sent an empty reason (a dead end for the editor).
describe('ActionConfirmDialog cancel — closed store then licence reason', () => {
  it('after the store confirmation the licence reason box takes over, and the retry carries BOTH the store answer and the reason', async () => {
    const lic = { unprovable: true, state: 'expired', date: '2026-01-01', canOverride: true }
    cancelRequest
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: false, error: 'The licence cannot be proven.', licenceBlocked: lic })
      .mockResolvedValueOnce({ ok: true, data: { id: 'req-1' } })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    await screen.findByText('Put the guard back without a store?')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore without a store' })).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore without a store' }))
    const box = await screen.findByLabelText(/Reason for override/)
    expect(screen.queryByText('Put the guard back without a store?')).toBeNull()
    // The reason box renders while the transition is still running, with the box disabled and the button still labelled "Completing…": wait for it to end.
    await waitFor(() => expect(box).toBeEnabled())
    expect(await screen.findByRole('button', { name: 'Complete with this reason' })).toBeDisabled()
    fireEvent.change(box, { target: { value: 'approved by ops' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Complete with this reason' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Complete with this reason' }))
    await waitFor(() => expect(cancelRequest).toHaveBeenCalledTimes(3))
    expect(cancelRequest.mock.calls[2][0]).toEqual(expect.objectContaining({ confirmClosedStore: true, licenceOverrideReason: 'approved by ops' }))
  })

  // R2-F2. Failure caught: the store closing between the licence step and its retry set restorePrompt while the licence step kept the dialog, so the admin
  // was never asked and the next click sent confirmClosedStore: true (the guard restored without a store unasked).
  it('licence step first, then the store closes: the store question shows, and confirmClosedStore is only sent after the admin answers it', async () => {
    const lic = { unprovable: true, state: 'expired', date: '2026-01-01', canOverride: true }
    cancelRequest
      .mockResolvedValueOnce({ ok: false, error: 'The licence cannot be proven.', licenceBlocked: lic })
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: true, data: { id: 'req-1' }, restoredWithoutStore: true })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    const box = await screen.findByLabelText(/Reason for override/)
    await waitFor(() => expect(box).toBeEnabled())   // the transition that raised the licence step has ended
    fireEvent.change(box, { target: { value: 'approved by ops' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Complete with this reason' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Complete with this reason' }))
    expect(await screen.findByText('Put the guard back without a store?')).toBeTruthy()
    expect(screen.getByText(SENTENCE)).toBeTruthy()
    expect(screen.queryByLabelText(/Reason for override/)).toBeNull()
    expect(cancelRequest).toHaveBeenCalledTimes(2)
    expect(cancelRequest.mock.calls[1][0]).not.toHaveProperty('confirmClosedStore')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore without a store' })).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore without a store' }))
    await waitFor(() => expect(cancelRequest).toHaveBeenCalledTimes(3))
    expect(cancelRequest.mock.calls[2][0]).toEqual(expect.objectContaining({ confirmClosedStore: true, licenceOverrideReason: 'approved by ops' }))
  })
})
