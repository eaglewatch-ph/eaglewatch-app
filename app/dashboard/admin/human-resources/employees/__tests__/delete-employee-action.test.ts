import { beforeEach, describe, expect, it, vi } from 'vitest'

// deleteEmployee used to ignore the DB error: a refused delete (FK from movements / payroll, RLS) still
// redirected to the list as if the employee were gone. It now reads { error } and throws a short message.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  redirect: vi.fn(),
  eq: vi.fn(),
  select: vi.fn(),
  gate: { ok: true } as { ok: boolean; error?: string },
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => m.gate }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ delete: () => ({ eq: (...a: unknown[]) => { m.eq(...a); return { select: (...s: unknown[]) => m.select(...s) } } }) }) }),
}))

import { deleteEmployee } from '../actions'

const ZERO_ROWS = 'Could not delete the employee — they may already be deleted, or you may not have access. Reload and try again.'

beforeEach(() => {
  vi.clearAllMocks()
  m.gate = { ok: true }
  m.select.mockResolvedValue({ data: [{ id: 'emp-1' }], error: null })
})

describe('deleteEmployee', () => {
  it('deletes the row, revalidates and redirects to the list when the write lands', async () => {
    await deleteEmployee('emp-1')
    expect(m.eq).toHaveBeenCalledWith('id', 'emp-1')
    expect(m.select).toHaveBeenCalledWith('id')
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/human-resources/employees')
    expect(m.redirect).toHaveBeenCalledWith('/dashboard/admin/human-resources/employees')
  })

  it('REJECTS with a linked-records message on a foreign-key refusal, and does not redirect', async () => {
    m.select.mockResolvedValue({ data: null, error: { code: '23503', message: 'update or delete violates foreign key constraint "x"' } })
    await expect(deleteEmployee('emp-1')).rejects.toThrow('This employee has linked records and cannot be deleted.')
    expect(m.redirect).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS with the resign-instead copy when the cascade hits the settled-period freeze [F1], and does not redirect', async () => {
    m.select.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'sa_settled_window', details: '2026-10-A' } })
    const err = await deleteEmployee('emp-1').catch((e: Error) => e)
    expect((err as Error).message).toBe('This employee has submitted SA payroll history and cannot be deleted — mark them resigned instead.')
    expect((err as Error).message).not.toContain('sa_settled_window')
    expect(m.redirect).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('a different P0001 raise is NOT mistaken for the settled-history refusal', async () => {
    m.select.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'something else' } })
    await expect(deleteEmployee('emp-1')).rejects.toThrow('Could not delete the employee — try again.')
  })

  it('REJECTS with a generic message on any other database error, never leaking the raw text', async () => {
    m.select.mockResolvedValue({ data: null, error: { message: 'new row violates row-level security policy' } })
    await expect(deleteEmployee('emp-1')).rejects.toThrow('Could not delete the employee — try again.')
    expect(m.redirect).not.toHaveBeenCalled()
  })

  it('REJECTS when the delete matched 0 rows (RLS filters it silently), never redirecting as if the employee were gone', async () => {
    m.select.mockResolvedValue({ data: [], error: null })
    await expect(deleteEmployee('emp-1')).rejects.toThrow(ZERO_ROWS)
    expect(m.redirect).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS the same way when no rows array comes back at all', async () => {
    m.select.mockResolvedValue({ data: null, error: null })
    await expect(deleteEmployee('emp-1')).rejects.toThrow(ZERO_ROWS)
    expect(m.redirect).not.toHaveBeenCalled()
  })

  it('still throws the gate denial and never touches the table', async () => {
    m.gate = { ok: false, error: 'Read-only access' }
    await expect(deleteEmployee('emp-1')).rejects.toThrow('Read-only access')
    expect(m.eq).not.toHaveBeenCalled()
    expect(m.select).not.toHaveBeenCalled()
  })
})
