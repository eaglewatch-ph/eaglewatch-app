import { beforeEach, describe, expect, it, vi } from 'vitest'

// deleteTempOut used to ignore the DB error: a refused / failed delete resolved normally and the
// caller (the in-app confirm dialog) would have toasted "deleted" for a row that was still there.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  eq: vi.fn(),
  sel: vi.fn(),
  gate: { ok: true } as { ok: boolean; error?: string },
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: true, userId: 'u1' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => m.gate }))
vi.mock('@/lib/employee-statuses', () => ({ isPermanentOutStatus: () => false }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ delete: () => ({ eq: (...a: unknown[]) => { m.eq(...a); return { select: (...b: unknown[]) => m.sel(...b) } } }) }) }),
}))

import { deleteTempOut } from '../temp-out-actions'

beforeEach(() => {
  vi.clearAllMocks()
  m.gate = { ok: true }
  m.sel.mockResolvedValue({ data: [{ id: "to-1" }], error: null })
})

describe('deleteTempOut', () => {
  it('deletes the row and revalidates when the write lands', async () => {
    await expect(deleteTempOut('to-1')).resolves.toBeUndefined()
    expect(m.eq).toHaveBeenCalledWith('id', 'to-1')
    expect(m.revalidatePath).toHaveBeenCalled()
  })

  it('REJECTS when the database refuses the delete, and does not revalidate', async () => {
    m.sel.mockResolvedValue({ data: null, error: { message: 'new row violates row-level security policy' } })
    await expect(deleteTempOut('to-1')).rejects.toThrow('Could not delete the temp-out entry — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS when 0 rows were deleted (already gone, or hidden by RLS), and does not revalidate', async () => {
    m.sel.mockResolvedValue({ data: [], error: null })
    await expect(deleteTempOut('to-1')).rejects.toThrow('That temp-out entry was removed or you no longer have access — refresh the page.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('still throws the gate denial and never touches the table', async () => {
    m.gate = { ok: false, error: 'Read-only access' }
    await expect(deleteTempOut('to-1')).rejects.toThrow('Read-only access')
    expect(m.eq).not.toHaveBeenCalled()
  })
})
