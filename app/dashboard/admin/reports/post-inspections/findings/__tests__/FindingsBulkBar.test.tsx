import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import FindingsBulkBar from '../FindingsBulkBar'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

// bulk/undoFindingStatus no longer revalidatePath — onDone (the parent's
// router.refresh()) is the ONLY repaint. Both actions are sequential loops of
// up to 200 updates, so a transport rejection mid-loop leaves partial writes:
// onDone must still fire exactly once and the bar must not stay busy.
const { bulk, undo, toast } = vi.hoisted(() => ({
  bulk: vi.fn(),
  undo: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}))
vi.mock('../actions', () => ({ bulkSetFindingStatus: bulk, undoFindingStatus: undo }))
vi.mock('sonner', () => ({ toast }))

const IDS = ['f1', 'f2']
function setup() {
  const onClear = vi.fn()
  const onDone = vi.fn()
  render(<FindingsBulkBar ids={IDS} onClear={onClear} onDone={onDone} />)
  return { onClear, onDone }
}
const resolveBtn = () => screen.getByRole('button', { name: 'Resolve' })
const OK = { ok: true, applied: 2, skipped: [], undoItems: [{ id: 'f1', prev: 'open' }, { id: 'f2', prev: 'open' }] }

describe('FindingsBulkBar', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('success: toasts, clears the selection and calls onDone exactly once', async () => {
    bulk.mockResolvedValueOnce(OK)
    const { onClear, onDone } = setup()
    fireEvent.click(resolveBtn())
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(bulk).toHaveBeenCalledWith({ ids: IDS, status: 'resolved' })
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(resolveBtn()).toBeEnabled()
  })

  it('action rejects mid-run: shows an error, onDone once, button re-enabled', async () => {
    bulk.mockRejectedValueOnce(new Error('network'))
    const { onClear, onDone } = setup()
    fireEvent.click(resolveBtn())
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).toMatch(/some findings may have changed.*try again/i)
    expect(toast.success).not.toHaveBeenCalled()
    // Selection is kept so the admin can retry the (idempotent) bulk change.
    expect(onClear).not.toHaveBeenCalled()
    await waitFor(() => expect(resolveBtn()).toBeEnabled())
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  // #2066: signed out (the middleware's 401): the note, nothing written, and no onDone (the parent's refresh would redirect to /login and lose the selection).
  it('action rejects as signed out: the signed-out note, onDone x0, selection kept, button re-enabled', async () => {
    bulk.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    const { onClear, onDone } = setup()
    fireEvent.click(resolveBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    await waitFor(() => expect(resolveBtn()).toBeEnabled())
    expect(onDone).not.toHaveBeenCalled()
    expect(onClear).not.toHaveBeenCalled()
  })

  it('action returns an error: shows it, still repaints once (the catch path can return after a partial write), button re-enabled', async () => {
    bulk.mockResolvedValueOnce({ error: 'Not allowed' })
    const { onDone } = setup()
    fireEvent.click(resolveBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed'))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(resolveBtn()).toBeEnabled())
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  async function clickUndo() {
    bulk.mockResolvedValueOnce(OK)
    const { onDone } = setup()
    fireEvent.click(resolveBtn())
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    const opts = toast.success.mock.calls[0][1] as { action: { onClick: () => Promise<void> } }
    onDone.mockClear()
    toast.error.mockClear(); toast.success.mockClear()
    return { onDone, undoClick: opts.action.onClick }
  }

  it('Undo success: onDone exactly once', async () => {
    const { onDone, undoClick } = await clickUndo()
    undo.mockResolvedValueOnce({ ok: true, applied: 2, skipped: [], undoItems: [] })
    await undoClick()
    expect(undo).toHaveBeenCalledWith({ items: OK.undoItems, from: 'resolved' })
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('Undo rejects: shows an error and still calls onDone exactly once', async () => {
    const { onDone, undoClick } = await clickUndo()
    undo.mockRejectedValueOnce(new Error('network'))
    await expect(undoClick()).resolves.toBeUndefined()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).toMatch(/undo failed.*try again/i)
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('Undo rejects as signed out: the signed-out note and onDone x0', async () => {
    const { onDone, undoClick } = await clickUndo()
    undo.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    await undoClick()
    expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE)
    expect(onDone).not.toHaveBeenCalled()
  })

  it('Undo returns an error: shows it and still repaints once', async () => {
    const { onDone, undoClick } = await clickUndo()
    undo.mockResolvedValueOnce({ error: 'Nope' })
    await undoClick()
    expect(toast.error).toHaveBeenCalledWith('Nope')
    expect(onDone).toHaveBeenCalledTimes(1)
  })
})
