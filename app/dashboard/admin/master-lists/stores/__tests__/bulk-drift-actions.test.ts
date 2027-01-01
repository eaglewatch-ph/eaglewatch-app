import { beforeEach, describe, expect, it, vi } from 'vitest'

// bulkResolveDrift loops matchIdofHours / saveDutyShift per item. Both revalidate
// by default (their other callers have no refresh of their own); the bulk modal
// router.refresh()es once after the whole batch, so each per-item call must opt
// out — otherwise every item adds a full re-render to the action response.

const m = vi.hoisted(() => ({ matchIdofHours: vi.fn(), saveDutyShift: vi.fn(), restoreIdofHours: vi.fn() }))

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/idofs/actions', () => ({
  matchIdofHours: m.matchIdofHours,
  restoreIdofHours: m.restoreIdofHours,
}))
vi.mock('../duty-actions', () => ({ saveDutyShift: m.saveDutyShift }))

import { bulkResolveDrift, undoMatchIdofHours } from '../bulk-drift-actions'

const line = (id: string) => ({ id, hours: 10, start_date: '2026-01-01', end_date: null })
const undoOf = (id: string) => ({ changedAt: `2026-09-25 00:00:00.000001+00 ${id}`, lines: [{ id, new_id: `${id}-new`, old_hours: 10 }] })

beforeEach(() => {
  vi.clearAllMocks()
  m.matchIdofHours.mockResolvedValue({ ok: true })
  m.saveDutyShift.mockResolvedValue(undefined)
  m.restoreIdofHours.mockResolvedValue({ ok: true })
})

describe('bulkResolveDrift — per-item calls opt out of revalidation', () => {
  it("direction 'idof': every matchIdofHours call carries revalidate:false", async () => {
    const res = await bulkResolveDrift({
      direction: 'idof',
      items: [
        { detachmentId: 'd1', shift: 'ds', lines: [line('i1')], newHours: 8 },
        { detachmentId: 'd2', shift: 'ns', lines: [line('i2')], newHours: 12 },
      ],
    })
    expect(res).toMatchObject({ ok: true, updated: 2 })
    expect(m.matchIdofHours).toHaveBeenCalledTimes(2)
    for (const [arg] of m.matchIdofHours.mock.calls) expect(arg).toMatchObject({ revalidate: false })
  })

  it("direction 'window': every saveDutyShift call carries revalidate:false and still reconciles", async () => {
    const res = await bulkResolveDrift({
      direction: 'window',
      items: [
        { detachmentId: 'd1', shift: 'ds', newHours: 8, windowStart: '08:00' },
        { detachmentId: 'd2', shift: 'ns', newHours: 12, windowStart: '20:00' },
      ],
    })
    expect(res).toMatchObject({ ok: true, updated: 2 })
    expect(m.saveDutyShift).toHaveBeenCalledTimes(2)
    for (const call of m.saveDutyShift.mock.calls) expect(call[4]).toEqual({ reconciled: true, revalidate: false })
  })
})

describe('bulkResolveDrift — the dated change and its undo data', () => {
  it('sends each item its lines and the run\'s date, and hands back what each one wrote', async () => {
    m.matchIdofHours.mockResolvedValueOnce({ ok: true, undo: undoOf('i1') }).mockResolvedValueOnce({ error: 'Reload the page.' })
    const res = await bulkResolveDrift({
      direction: 'idof', fromDate: '2026-09-01',
      items: [
        { detachmentId: 'd1', shift: 'ds', lines: [line('i1')], newHours: 8 },
        { detachmentId: 'd2', shift: 'ds', lines: [line('i2')], newHours: 8 },
      ],
    })
    expect(m.matchIdofHours).toHaveBeenNthCalledWith(1, expect.objectContaining({ lines: [line('i1')], fromDate: '2026-09-01', newHours: 8 }))
    expect(res).toMatchObject({ updated: 1, failed: [{ detachmentId: 'd2', error: 'Reload the page.' }] })
    expect(res.undo).toEqual([{ detachmentId: 'd1', shift: 'ds', undo: undoOf('i1') }])
  })

  it('a line both shifts share is not sent again once changed (as first shown it would be refused as stale)', async () => {
    m.matchIdofHours.mockResolvedValueOnce({ ok: true, undo: undoOf('i1') })
    const res = await bulkResolveDrift({
      direction: 'idof', fromDate: '2026-09-01',
      items: [
        { detachmentId: 'd1', shift: 'ds', lines: [line('i1')], newHours: 8 },
        { detachmentId: 'd1', shift: 'ns', lines: [line('i1')], newHours: 8 },
      ],
    })
    expect(m.matchIdofHours).toHaveBeenCalledTimes(1)
    expect(res).toMatchObject({ updated: 2, failed: [] })
  })
})

describe('bulkResolveDrift — one line, two different targets', () => {
  it('fails both shifts before anything is sent, and still saves the other store', async () => {
    const res = await bulkResolveDrift({
      direction: 'idof', fromDate: '2026-09-01',
      items: [
        { detachmentId: 'd1', shift: 'ds', lines: [line('i1')], newHours: 8 },
        { detachmentId: 'd2', shift: 'ds', lines: [line('i2')], newHours: 8 },
        { detachmentId: 'd1', shift: 'ns', lines: [line('i1')], newHours: 14 },
      ],
    })
    const error = 'Day and night share an IDOF line but need different hours. Nothing was changed. Correct the hours by hand on the line.'
    expect(m.matchIdofHours.mock.calls.map(([a]) => a.detachmentId)).toEqual(['d2'])
    expect(res).toMatchObject({ updated: 1, failed: [{ detachmentId: 'd1', shift: 'ds', error }, { detachmentId: 'd1', shift: 'ns', error }] })
  })
})

describe('undoMatchIdofHours — per-item restores opt out of revalidation', () => {
  it('every restoreIdofHours call carries revalidate:false', async () => {
    const res = await undoMatchIdofHours({
      items: [
        { detachmentId: 'd1', shift: 'ds', undo: undoOf('i1') },
        { detachmentId: 'd2', shift: 'ns', undo: undoOf('i2') },
      ],
    })
    expect(res).toMatchObject({ ok: true, reverted: 2 })
    expect(m.restoreIdofHours).toHaveBeenCalledTimes(2)
    for (const [arg] of m.restoreIdofHours.mock.calls) expect(arg).toMatchObject({ revalidate: false })
    expect(m.restoreIdofHours).toHaveBeenNthCalledWith(1, expect.objectContaining({ undo: undoOf('i1') }))
  })
})
