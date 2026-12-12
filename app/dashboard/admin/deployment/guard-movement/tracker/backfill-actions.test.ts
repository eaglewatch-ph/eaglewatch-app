// bulkBackfillMovements re-checks at the write boundary: a guard who got a report after the page rendered is a
// per-guard conflict (nothing filed for them), and a failed re-check files nothing at all.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const submitMovement = vi.hoisted(() => vi.fn())
vi.mock('@/lib/movements/submit', () => ({ submitMovement }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
const selectAllInChunks = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks }))

import { bulkBackfillMovements } from './backfill-actions'

const filing = (guardId: string) => ({
  guardId, detachmentId: 'd1', movementType: 'awol_unverified', effectiveDate: '2026-09-01', expectedReturn: null, notes: 'x',
}) as Parameters<typeof bulkBackfillMovements>[0][number]

beforeEach(() => {
  submitMovement.mockReset()
  submitMovement.mockResolvedValue({ ok: true })
  selectAllInChunks.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('bulkBackfillMovements stale-page re-check', () => {
  it('files nothing for a guard who now has a report, and still files the others', async () => {
    selectAllInChunks.mockImplementation(async (ids: string[]) => (ids[0] === 'g2' ? [{ id: 'r1' }] : []))
    const res = await bulkBackfillMovements([filing('g1'), filing('g2')])
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.results.find((r) => r.guardId === 'g2')).toMatchObject({ ok: false })
    expect(res.results.find((r) => r.guardId === 'g1')).toMatchObject({ ok: true })
    expect(submitMovement).toHaveBeenCalledTimes(1)
  })

  it('catches a report filed WHILE the batch runs: the second guard is re-checked right before its own write', async () => {
    let reportFiled = false
    submitMovement.mockImplementation(async () => { reportFiled = true; return { ok: true } }) // a supervisor files during guard 1's write
    selectAllInChunks.mockImplementation(async (ids: string[]) => (ids[0] === 'g2' && reportFiled ? [{ id: 'r1' }] : []))
    const res = await bulkBackfillMovements([filing('g1'), filing('g2')])
    expect(res.ok && res.results.map((r) => r.ok)).toEqual([true, false])
    expect(submitMovement).toHaveBeenCalledTimes(1)
  })

  it('fails only that row (files nothing for it) when its re-check read fails', async () => {
    selectAllInChunks.mockImplementation(async (ids: string[]) => { if (ids[0] === 'g1') throw new Error('db down'); return [] })
    const res = await bulkBackfillMovements([filing('g1'), filing('g2')])
    expect(res.ok && res.results.map((r) => r.ok)).toEqual([false, true])
    expect(submitMovement).toHaveBeenCalledTimes(1)
  })

  it('reports a filing the database parked as a needs_review duplicate as a conflict, not a plain success', async () => {
    selectAllInChunks.mockResolvedValue([])
    submitMovement.mockImplementation(async (fd: FormData) => ({ ok: true, id: 'm1', isDuplicate: fd.get('guardId') === 'g1' }))
    const res = await bulkBackfillMovements([filing('g1'), filing('g2')])
    expect(res.ok && res.results.map((r) => r.ok)).toEqual([false, true])
    expect(res.ok && res.results[0].error).toMatch(/already filed/i)
  })

  it('asks the database to refuse a guard who has a report by the time the filing locks them (two admins), and relays its answer per guard', async () => {
    selectAllInChunks.mockResolvedValue([])
    submitMovement.mockImplementation(async (fd: FormData) =>
      fd.get('guardId') === 'g1' ? { ok: false, error: 'A report was filed for this guard since the page loaded. Refresh and review it instead.', guardChanged: true } : { ok: true, id: 'm2', isDuplicate: false })
    const res = await bulkBackfillMovements([filing('g1'), filing('g2')])
    expect(submitMovement).toHaveBeenCalledWith(expect.any(FormData), expect.objectContaining({ requireNoTrackerReport: true }))
    expect(res.ok && res.results).toEqual([
      { guardId: 'g1', ok: false, error: expect.stringMatching(/report was filed/i) },
      { guardId: 'g2', ok: true },
    ])
  })

  it('files against the status the admin selected, so a guard another admin already moved is a per-guard conflict, not a revert', async () => {
    selectAllInChunks.mockResolvedValue([])
    // submitMovement answers the database's expected-status mismatch for the guard whose status moved on
    submitMovement.mockImplementation(async (fd: FormData, opts: { expectedGuardStatus?: string | null }) =>
      fd.get('guardId') === 'g1' && opts.expectedGuardStatus === 'awol_unverified'
        ? { ok: false, error: 'This guard changed since the page loaded. Refresh and review.', guardChanged: true }
        : { ok: true, id: 'm3', isDuplicate: false })
    const res = await bulkBackfillMovements([filing('g1'), filing('g2')])
    expect(submitMovement).toHaveBeenCalledWith(expect.any(FormData), expect.objectContaining({ expectedGuardStatus: 'awol_unverified' }))
    expect(res.ok && res.results[0]).toMatchObject({ guardId: 'g1', ok: false })
  })
})
