import { beforeEach, describe, expect, it, vi } from 'vitest'

// clearSlot used to ignore the DB error on the slot delete (and a 0-row delete, hidden by RLS, resolved as
// "cleared"): the unlinked-names panel dropped the row and toasted success. It is now one `set_guard_slot` call
// with an all-NULL target: a refusal raises in the database and rejects here.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  rpc: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: true, userId: 'u1' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  assertSectionView: async () => undefined,
}))
vi.mock('@/lib/dtr-scope', () => ({ getManpowerEditableDetachmentIds: async () => null }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: (...a: unknown[]) => m.rpc(...a) }),
}))

import { clearSlot } from '../slot-actions'

beforeEach(() => {
  vi.clearAllMocks()
  m.rpc.mockResolvedValue({ data: 'cleared', error: null })
})

describe('clearSlot', () => {
  it('clears through set_guard_slot with an all-NULL target and (by default) revalidates', async () => {
    await expect(clearSlot('det-1', 3)).resolves.toBe('cleared')
    expect(m.rpc).toHaveBeenCalledWith('set_guard_slot', {
      p_detachment_id: 'det-1', p_slot: 3, p_name: null, p_phone: null, p_employee_id: null,
    })
    expect(m.revalidatePath).toHaveBeenCalled()
  })

  it('an already-empty slot resolves "unchanged" (verified empty)', async () => {
    m.rpc.mockResolvedValue({ data: 'unchanged', error: null })
    await expect(clearSlot('det-1', 3, { revalidate: false })).resolves.toBe('unchanged')
  })

  it('with an expectation it is a compare-and-swap: the identity goes to the database as p_check_current', async () => {
    await expect(clearSlot('det-1', 3, { expect: { name: 'Juan', phone: null, employeeId: null } })).resolves.toBe('cleared')
    expect(m.rpc).toHaveBeenCalledWith('set_guard_slot', {
      p_detachment_id: 'det-1', p_slot: 3, p_name: null, p_phone: null, p_employee_id: null,
      p_check_current: true, p_cur_employee_id: null, p_cur_name: 'Juan', p_cur_phone: null,
    })
  })

  it('a slot that changed since the caller saw it resolves "stale" and revalidates nothing', async () => {
    m.rpc.mockResolvedValue({ data: 'stale', error: null })
    await expect(clearSlot('det-1', 3, { expect: { name: 'Juan', phone: null, employeeId: null } })).resolves.toBe('stale')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS when the database refuses the clear — no revalidation', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } })
    await expect(clearSlot('det-1', 3, { revalidate: true })).rejects.toThrow('Could not clear the slot — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS the same way on the unlinked-panel path ({ revalidate: false })', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } })
    await expect(clearSlot('det-1', 3, { revalidate: false })).rejects.toThrow('Could not clear the slot — try again.')
  })
})
