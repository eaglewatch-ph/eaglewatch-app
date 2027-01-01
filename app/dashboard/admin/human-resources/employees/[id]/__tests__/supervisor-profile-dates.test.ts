import { beforeEach, describe, expect, it, vi } from 'vitest'

// The dates of the profile form. A form left open while someone else changed "Supervisor since" must not put the old value back.
const db = vi.hoisted(() => ({ rpc: vi.fn(), upsert: vi.fn(), update: vi.fn(), filter: vi.fn(), moved: vi.fn() }))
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
    from: () => ({
      upsert: db.upsert,
      delete: () => ({ eq: async () => ({ error: null }) }),
      update: (values: unknown) => {
        db.update(values)
        const chain = { eq: (...a: unknown[]) => { db.filter('eq', ...a); return chain }, is: (...a: unknown[]) => { db.filter('is', ...a); return chain }, select: () => ({ maybeSingle: db.moved }) }
        return chain
      },
    }),
  }),
}))

import { upsertSupervisorProfile } from '../supervisor-profile-actions'

const save = (fields: Record<string, string>) => {
  const fd = new FormData()
  const all = { license_expiry_date: '', license_expiry_date_original: '', license_touched: '0', ...fields }
  for (const [k, v] of Object.entries(all)) fd.append(k, v)
  return upsertSupervisorProfile('emp-1', {}, fd)
}
const opened = { start_date_original: '2025-01-06' }

beforeEach(() => {
  db.rpc.mockReset().mockResolvedValue({ data: [{ employee_id: 'emp-1', result: 'saved' }], error: null })
  db.upsert.mockReset().mockResolvedValue({ error: null })
  db.update.mockReset()
  db.filter.mockReset()
  db.moved.mockReset().mockResolvedValue({ data: { employee_id: 'emp-1' }, error: null })
})

describe('supervisor profile dates', () => {
  it('writes no date the form did not change', async () => {
    await save({ ...opened, start_date: '2025-01-06' })
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.upsert.mock.calls[0][0]).not.toHaveProperty('start_date')
  })

  it('sends a changed "Supervisor since" with the value the form was opened with, and stops when it moved', async () => {
    db.rpc.mockResolvedValue({ data: [{ employee_id: 'emp-1', result: 'stale' }], error: null })
    const result = await save({ ...opened, start_date: '2025-03-03' })
    expect(db.rpc).toHaveBeenCalledWith('set_supervisor_since', { p_rows: [{ employee_id: 'emp-1', expected: '2025-01-06', date: '2025-03-03' }] })
    expect(result.error).toMatch(/changed since you opened/)
    expect(db.upsert).not.toHaveBeenCalled()
  })

  // Caught: a page left open from before writing the old promotion order date, which no screen shows any more.
  it('does not write the old promotion order date, even when a form still posts it', async () => {
    const saved = await save({ ...opened, start_date: '2025-01-06', promotion_order_date: '2025-03-03', promotion_order_date_original: '' })
    expect(saved).toMatchObject({ ok: true })
    expect(db.upsert.mock.calls[0][0]).not.toHaveProperty('promotion_order_date')
    expect(db.update).not.toHaveBeenCalled()
  })

  it('refuses a form that posts a date without saying what it was opened with', async () => {
    const result = await save({ start_date: '2025-01-06' })
    expect(result.error).toMatch(/out of date/)
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.upsert).not.toHaveBeenCalled()
  })
})
