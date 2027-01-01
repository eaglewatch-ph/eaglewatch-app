import { beforeEach, describe, expect, it, vi } from 'vitest'

// saveDutyShift({ revalidate }) — the opt-out for callers that router.refresh()
// themselves (bulkResolveDrift's client). Default keeps every revalidatePath
// (DutyCells' popovers have no refresh of their own); false skips them all but
// still writes — including the reconciliation stamp.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  update: vi.fn(),
  rpc: vi.fn(),
  emit: vi.fn(),
  rpcError: null as { message: string } | null,
  access: { isAdmin: true, userId: 'user-1' } as { isAdmin: boolean; userId: string },
  allowed: ['det-1'] as string[] | null,
  // What sa_save_duty_shift answers: true/false = changed or not (#3086); null = an older body still returning void.
  rpcData: true as boolean | null,
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => m.access }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', () => ({ getManpowerEditableDetachmentIds: async () => m.allowed }))
vi.mock('@/lib/shift-audit/notify', () => ({ emitSaShiftChange: (...a: unknown[]) => m.emit(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      update: (p: unknown) => ({ eq: async () => { m.update(p); return { error: null } } }),
    }),
    rpc: async (...a: unknown[]) => { m.rpc(...a); return { data: m.rpcData, error: m.rpcError } },
  }),
}))

import { saveDutyShift } from '../duty-actions'

beforeEach(() => {
  vi.clearAllMocks()
  m.access = { isAdmin: true, userId: 'user-1' }
  m.allowed = ['det-1']
  m.rpcError = null
  m.rpcData = true
})

describe('saveDutyShift — revalidate option', () => {
  it('admin path, default: writes and revalidates the manpower pages + the detachment page', async () => {
    await saveDutyShift('det-1', 'ds', '08:00', '16:00')
    expect(m.update).toHaveBeenCalledWith({ duty_ds_start: '08:00', duty_ds_end: '16:00' })
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/master-lists/stores')
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/detachments/det-1')
    // The posts page shows the same hours: without this it keeps the old ones after a save.
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/detachments/det-1/posts')
    // Territories shows the same hours, for both clients: without these, Back keeps the old ones.
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/mcdonalds/territories')
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/planet-sports/territories')
  })

  it('admin path, { revalidate: true }: same as the default', async () => {
    await saveDutyShift('det-1', 'ds', '08:00', '16:00', { revalidate: true })
    expect(m.revalidatePath).toHaveBeenCalled()
  })

  it('admin path, { revalidate: false }: still writes, revalidates nothing', async () => {
    await saveDutyShift('det-1', 'ns', '20:00', '04:00', { revalidate: false })
    expect(m.update).toHaveBeenCalledWith({ duty_ns_start: '20:00', duty_ns_end: '04:00' })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('{ reconciled: true, revalidate: false }: stamps the reconciliation, revalidates nothing', async () => {
    await saveDutyShift('det-1', 'ds', '08:00', '16:00', { reconciled: true, revalidate: false })
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({
      duty_ds_start: '08:00', duty_ds_end: '16:00', drift_reconciled_by: 'user-1',
      drift_reconciled_at: expect.any(String),
    }))
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('SA (rpc) path honours the same option', async () => {
    m.access = { isAdmin: false, userId: 'sa-1' }
    await saveDutyShift('det-1', 'ds', '08:00', '16:00', { revalidate: false })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.revalidatePath).not.toHaveBeenCalled()
    await saveDutyShift('det-1', 'ds', '08:00', '16:00')
    expect(m.revalidatePath).toHaveBeenCalled()
  })
})

describe('saveDutyShift — SA shift-time notice', () => {
  it('SA path: notifies admins after the RPC succeeded, with this call\'s own times', async () => {
    m.access = { isAdmin: false, userId: 'sa-1' }
    await saveDutyShift('det-1', 'ds', '07:00', '19:00')
    expect(m.emit).toHaveBeenCalledTimes(1)
    expect(m.emit).toHaveBeenCalledWith({ detachmentId: 'det-1', changedBy: 'sa-1', shift: 'ds', start: '07:00', end: '19:00' })
    expect(m.rpc.mock.invocationCallOrder[0]).toBeLessThan(m.emit.mock.invocationCallOrder[0])
  })
  // #3086: two overlapping identical saves, or a repeat after a lost response: the second UPDATE changes 0 rows and the RPC says false.
  it('SA path: the RPC answering false (window unchanged) sends no notice, but still revalidates', async () => {
    m.access = { isAdmin: false, userId: 'sa-1' }
    m.rpcData = false
    await saveDutyShift('det-1', 'ds', '07:00', '19:00')
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.emit).not.toHaveBeenCalled()
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/master-lists/stores')
  })
  it('SA path: the RPC answering true (window changed) notifies once', async () => {
    m.access = { isAdmin: false, userId: 'sa-1' }
    m.rpcData = true
    await saveDutyShift('det-1', 'ds', '08:00', '19:00')
    expect(m.emit).toHaveBeenCalledTimes(1)
  })
  // Deploy gap: code ahead of the migration, the old function body returns void, so data is null.
  it('SA path: an old void-returning RPC (data null) still notifies as before', async () => {
    m.access = { isAdmin: false, userId: 'sa-1' }
    m.rpcData = null
    await saveDutyShift('det-1', 'ds', '08:00', '19:00')
    expect(m.emit).toHaveBeenCalledTimes(1)
  })
  it('admin path never notifies', async () => {
    await saveDutyShift('det-1', 'ds', '07:00', '19:00')
    expect(m.emit).not.toHaveBeenCalled()
  })
  it('a failed RPC throws and sends no notice', async () => {
    m.access = { isAdmin: false, userId: 'sa-1' }
    m.rpcError = { message: 'boom' }
    await expect(saveDutyShift('det-1', 'ds', '07:00', '19:00')).rejects.toThrow('boom')
    expect(m.emit).not.toHaveBeenCalled()
  })
  it('an out-of-scope SA is rejected before any write or notice', async () => {
    m.access = { isAdmin: false, userId: 'sa-1' }
    m.allowed = ['other']
    await expect(saveDutyShift('det-1', 'ds', '07:00', '19:00')).rejects.toThrow(/scope/)
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.emit).not.toHaveBeenCalled()
  })
})
