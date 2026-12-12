import { beforeEach, describe, expect, it, vi } from 'vitest'

// moveSlot used to delete both slot rows and insert them back from the app, ignoring every error: a failed
// insert after the delete lost the guard(s) and still resolved (the cell then offered "undo"). It is now ONE
// compare-and-swap database call (`move_guard_slot`), so a refused write changes nothing and is reported.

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

import { moveSlot } from '../slot-actions'

const src = { name: 'Juan', phone: '0917', employeeId: 'e1' }

beforeEach(() => {
  vi.clearAllMocks()
  m.rpc.mockResolvedValue({ data: { status: 'moved', displaced: null }, error: null })
})

describe('moveSlot', () => {
  it('moves through ONE move_guard_slot call carrying the expected source verbatim, and revalidates', async () => {
    await expect(moveSlot('det-1', 1, 3, { src })).resolves.toEqual({ status: 'moved', displaced: null })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc).toHaveBeenCalledWith('move_guard_slot', {
      p_detachment_id: 'det-1', p_from: 1, p_to: 3,
      p_src_employee_id: 'e1', p_src_name: 'Juan', p_src_phone: '0917',
      p_check_dst: false,
    })
    expect(m.revalidatePath).toHaveBeenCalled()
  })

  it('passes legacy blank / padded values verbatim (no trimming) and the destination expectation with p_check_dst', async () => {
    await moveSlot('det-1', 1, 3, {
      src: { name: '', phone: ' 0917 ', employeeId: null },
      dst: { name: 'Pedro', phone: null, employeeId: 'e2' },
    })
    expect(m.rpc).toHaveBeenCalledWith('move_guard_slot', {
      p_detachment_id: 'det-1', p_from: 1, p_to: 3,
      p_src_employee_id: null, p_src_name: '', p_src_phone: ' 0917 ',
      p_check_dst: true, p_dst_employee_id: 'e2', p_dst_name: 'Pedro', p_dst_phone: null,
    })
  })

  it('an explicit empty destination (dst: null) is checked as all-NULL', async () => {
    await moveSlot('det-1', 1, 3, { src, dst: null })
    expect(m.rpc).toHaveBeenCalledWith('move_guard_slot', expect.objectContaining({
      p_check_dst: true, p_dst_employee_id: null, p_dst_name: null, p_dst_phone: null,
    }))
  })

  it('returns the displaced guard mapped to the cell shape', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'moved', displaced: { employee_id: 'e2', guard_name: 'Pedro', guard_phone: '0918' } }, error: null })
    await expect(moveSlot('det-1', 1, 3, { src })).resolves.toEqual({
      status: 'moved', displaced: { employeeId: 'e2', name: 'Pedro', phone: '0918' },
    })
  })

  it('REJECTS when the database call fails — nothing moved, no revalidation', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } })
    await expect(moveSlot('det-1', 1, 3, { src })).rejects.toThrow('Could not move the guard — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('stale: resolves with the status and does NOT revalidate (nothing changed)', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'stale' }, error: null })
    await expect(moveSlot('det-1', 1, 3, { src })).resolves.toEqual({ status: 'stale' })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('same slot: resolves same_slot without touching the database', async () => {
    await expect(moveSlot('det-1', 2, 2, { src })).resolves.toEqual({ status: 'same_slot' })
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS an unknown status (never reported as moved)', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'weird' }, error: null })
    await expect(moveSlot('det-1', 1, 3, { src })).rejects.toThrow('Could not move the guard — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })
})
