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
        { detachmentId: 'd1', shift: 'ds', idofIds: ['i1'], newHours: 8 },
        { detachmentId: 'd2', shift: 'ns', idofIds: ['i2'], newHours: 12 },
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

describe("bulkResolveDrift — one signed record on two chosen shifts (direction 'idof')", () => {
  // Failure caught: the record is written once per shift, so the last length silently wins.
  it('different lengths → refused, nothing written', async () => {
    const res = await bulkResolveDrift({
      direction: 'idof',
      items: [
        { detachmentId: 'd2', shift: 'ds', idofIds: ['i9'], newHours: 12 },
        { detachmentId: 'd1', shift: 'ds', idofIds: ['i1', 'i2'], newHours: 12 },
        { detachmentId: 'd1', shift: 'ns', idofIds: ['i1'], newHours: 8 },
      ],
    })
    expect(res.error).toMatch(/same signed IDOF record/)
    expect(m.matchIdofHours).not.toHaveBeenCalled()
  })

  // Failure caught: the refusal also blocks the ordinary shared record, where both shifts agree.
  it('the same length on both shifts → written', async () => {
    const res = await bulkResolveDrift({
      direction: 'idof',
      items: [
        { detachmentId: 'd1', shift: 'ds', idofIds: ['i1'], newHours: 12 },
        { detachmentId: 'd1', shift: 'ns', idofIds: ['i1'], newHours: 12 },
      ],
    })
    expect(res).toMatchObject({ ok: true, updated: 2 })
    expect(m.matchIdofHours).toHaveBeenCalledTimes(2)
  })
})

describe('undoMatchIdofHours — per-item restores opt out of revalidation', () => {
  it('every restoreIdofHours call carries revalidate:false', async () => {
    const res = await undoMatchIdofHours({
      items: [
        { detachmentId: 'd1', shift: 'ds', rows: [{ idofId: 'i1', priorHours: 8 }] },
        { detachmentId: 'd2', shift: 'ns', rows: [{ idofId: 'i2', priorHours: 12 }] },
      ],
    })
    expect(res).toMatchObject({ ok: true, reverted: 2 })
    expect(m.restoreIdofHours).toHaveBeenCalledTimes(2)
    for (const [arg] of m.restoreIdofHours.mock.calls) expect(arg).toMatchObject({ revalidate: false })
  })
})
