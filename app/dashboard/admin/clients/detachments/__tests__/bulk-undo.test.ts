import { describe, it, expect, vi, beforeEach } from 'vitest'

const { undoStatus, undoMinYears, toast } = vi.hoisted(() => ({
  undoStatus: vi.fn(),
  undoMinYears: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}))
vi.mock('../bulk-actions', () => ({
  undoDetachmentStatusChange: (...a: unknown[]) => undoStatus(...a),
  undoBulkSetDetachmentMinYears: (...a: unknown[]) => undoMinYears(...a),
}))
vi.mock('sonner', () => ({ toast }))

import { runBulkUndo } from '../bulk-undo'
import { makeStatusUndoToken } from '@/lib/detachments/termination'

const B = '11111111-1111-4111-8111-111111111111'

describe('runBulkUndo', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('a partial status undo warns with the restored/skipped message (not a success toast) and refreshes', async () => {
    const msg = '1 store restored, 1 skipped (changed since).'
    undoStatus.mockResolvedValue({ ok: true, restored: 1, skipped: 1, message: msg })
    const refresh = vi.fn()
    const token = makeStatusUndoToken(B)
    await runBulkUndo(token, refresh)
    expect(undoStatus).toHaveBeenCalledWith(token)
    expect(undoMinYears).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledWith(msg)
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('a full status undo is a success toast', async () => {
    undoStatus.mockResolvedValue({ ok: true, restored: 2, skipped: 0, message: '2 stores restored.' })
    await runBulkUndo(makeStatusUndoToken(B), vi.fn())
    expect(toast.success).toHaveBeenCalledWith('2 stores restored.')
    expect(toast.warning).not.toHaveBeenCalled()
  })
  it('a refused status undo toasts the error', async () => {
    undoStatus.mockResolvedValue({ ok: false, error: 'This undo has expired.' })
    await runBulkUndo(makeStatusUndoToken(B), vi.fn())
    expect(toast.error).toHaveBeenCalledWith('This undo has expired.')
  })
  it('a thrown undo toasts a failure and still refreshes', async () => {
    undoStatus.mockRejectedValue(new Error('net'))
    const refresh = vi.fn()
    await runBulkUndo(makeStatusUndoToken(B), refresh)
    expect(toast.error).toHaveBeenCalledWith('Undo failed. Try again.')
    expect(refresh).toHaveBeenCalledTimes(1)
  })
  it('min-years tokens keep going to the min-years undo', async () => {
    undoMinYears.mockResolvedValue({ ok: true })
    const token = JSON.stringify({ __kind: 'min_years', before: {} })
    await runBulkUndo(token, vi.fn())
    expect(undoMinYears).toHaveBeenCalledWith(token)
    expect(undoStatus).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalled()
  })
})
