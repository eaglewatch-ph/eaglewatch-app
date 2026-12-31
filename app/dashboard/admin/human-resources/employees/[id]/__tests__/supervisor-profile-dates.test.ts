import { beforeEach, describe, expect, it, vi } from 'vitest'

// The two dates of the profile form. A form left open while someone else changed one must not put the old value back.
const db = vi.hoisted(() => ({ rpc: vi.fn(), upsert: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => {} }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { userId: 'u1' } }) }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { employee: {} }, logAuditEvent: async () => {} }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) }),
  createAdminClientAs: () => ({}),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    rpc: db.rpc,
    from: () => ({ upsert: db.upsert, delete: () => ({ eq: async () => ({ error: null }) }) }),
  }),
}))

import { upsertSupervisorProfile } from '../supervisor-profile-actions'

const save = (fields: Record<string, string>) => {
  const fd = new FormData()
  const all = { license_expiry_date: '', license_expiry_date_original: '', license_touched: '0', ...fields }
  for (const [k, v] of Object.entries(all)) fd.append(k, v)
  return upsertSupervisorProfile('emp-1', {}, fd)
}
const opened = { start_date_original: '2025-01-06', promotion_order_date_original: '2025-02-03' }

beforeEach(() => {
  db.rpc.mockReset().mockResolvedValue({ data: [{ employee_id: 'emp-1', result: 'saved' }], error: null })
  db.upsert.mockReset().mockResolvedValue({ error: null })
})

describe('supervisor profile dates', () => {
  it('writes neither date when the form did not change it', async () => {
    await save({ ...opened, start_date: '2025-01-06', promotion_order_date: '2025-02-03' })
    expect(db.rpc).not.toHaveBeenCalled()
    expect(Object.keys(db.upsert.mock.calls[0][0])).not.toEqual(expect.arrayContaining(['start_date']))
    expect(Object.keys(db.upsert.mock.calls[0][0])).not.toEqual(expect.arrayContaining(['promotion_order_date']))
  })

  it('sends a changed "Supervisor since" with the value the form was opened with, and stops when it moved', async () => {
    db.rpc.mockResolvedValue({ data: [{ employee_id: 'emp-1', result: 'stale' }], error: null })
    const result = await save({ ...opened, start_date: '2025-03-03', promotion_order_date: '2025-02-03' })
    expect(db.rpc).toHaveBeenCalledWith('set_supervisor_since', { p_rows: [{ employee_id: 'emp-1', expected: '2025-01-06', date: '2025-03-03' }] })
    expect(result.error).toMatch(/changed since you opened/)
    expect(db.upsert).not.toHaveBeenCalled()
  })

  it('refuses a form that posts a date without saying what it was opened with', async () => {
    const result = await save({ start_date: '2025-01-06' })
    expect(result.error).toMatch(/out of date/)
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.upsert).not.toHaveBeenCalled()
  })
})
