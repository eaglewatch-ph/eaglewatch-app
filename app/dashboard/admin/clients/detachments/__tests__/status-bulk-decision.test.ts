import { describe, it, expect, vi, beforeEach } from 'vitest'
import { decideStatusBulk, STATUS_CHECK_FAILED } from '../status-bulk-decision'
import { DEFAULT_BULK_CONFIRM_THRESHOLD, type BulkSelection } from '@/components/admin/queue-page/bulk-selection'

const ids = (n: number): BulkSelection => ({ mode: 'ids', ids: Array.from({ length: n }, (_, i) => `id-${i}`) })
const filterSel: BulkSelection = { mode: 'filter', filter: {} as never, excludedIds: [] }
const applied = { ok: true as const, applied: 2 }

const countDatedTerminated = vi.fn()
const applyBulk = vi.fn()
const deps = { countDatedTerminated, applyBulk }

beforeEach(() => {
  vi.clearAllMocks()
  countDatedTerminated.mockResolvedValue(0)
  applyBulk.mockResolvedValue(applied)
})

describe('decideStatusBulk (the bulk bar confirmation gate)', () => {
  it('→ Terminated ALWAYS opens the dialog (it needs the date) and never checks or applies', async () => {
    expect(await decideStatusBulk('terminated', ids(1), 1, deps)).toEqual({ kind: 'dialog', datedCount: 0 })
    expect(countDatedTerminated).not.toHaveBeenCalled()
    expect(applyBulk).not.toHaveBeenCalled()
  })

  it('filter mode ALWAYS opens the dialog, even with nothing dated and a tiny count', async () => {
    expect(await decideStatusBulk('operational', filterSel, 1, deps)).toEqual({ kind: 'dialog', datedCount: 0 })
    expect(applyBulk).not.toHaveBeenCalled()
  })

  it('a selection holding dated terminated stores opens the dialog with that count (the mistake/reopened question)', async () => {
    countDatedTerminated.mockResolvedValue(3)
    const sel = ids(2)
    expect(await decideStatusBulk('single_post', sel, 2, deps)).toEqual({ kind: 'dialog', datedCount: 3 })
    expect(countDatedTerminated).toHaveBeenCalledWith(sel)
    expect(applyBulk).not.toHaveBeenCalled()
  })

  it('a clean ids-mode selection at the threshold applies directly and returns the result', async () => {
    const sel = ids(DEFAULT_BULK_CONFIRM_THRESHOLD)
    const d = await decideStatusBulk('operational', sel, DEFAULT_BULK_CONFIRM_THRESHOLD, deps)
    expect(d).toEqual({ kind: 'done', result: applied })
    expect(applyBulk).toHaveBeenCalledWith('operational', sel)
  })

  it('a clean ids-mode selection ABOVE the threshold still opens the dialog (typed-count gate)', async () => {
    const n = DEFAULT_BULK_CONFIRM_THRESHOLD + 1
    expect(await decideStatusBulk('operational', ids(n), n, deps)).toEqual({ kind: 'dialog', datedCount: 0 })
    expect(applyBulk).not.toHaveBeenCalled()
  })

  it('a refused direct apply is handed back as the result (not swallowed)', async () => {
    applyBulk.mockResolvedValue({ ok: false, error: 'nope' })
    expect(await decideStatusBulk('operational', ids(1), 1, deps)).toEqual({ kind: 'done', result: { ok: false, error: 'nope' } })
  })

  it('if the dated-store check fails it refuses (never guesses): error result, nothing applied', async () => {
    countDatedTerminated.mockRejectedValue(new Error('boom'))
    expect(await decideStatusBulk('operational', ids(1), 1, deps)).toEqual({
      kind: 'done', result: { ok: false, error: 'Could not check the selection. Try again.' },
    })
    expect(STATUS_CHECK_FAILED).toBe('Could not check the selection. Try again.')
    expect(applyBulk).not.toHaveBeenCalled()
  })
})
