import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// deletePayrollPeriod is a Promise<void> thrower and its client now toasts "deleted" on resolve,
// so a failed DB delete must REJECT — it used to be swallowed silently.

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  deleteResult: { error: null as null | { message: string; code?: string } },
  // rows `.delete().eq().select('id')` returns; [] models RLS filtering the DELETE to 0 rows
  returned: [{ id: 'p1' }] as { id: string }[],
  eq: vi.fn(),
  from: vi.fn(),
  requireSectionEdit: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.requireSectionEdit }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      mocks.from(table)
      return {
        delete: () => ({
          eq: (...a: unknown[]) => {
            mocks.eq(...a)
            return Object.assign(Promise.resolve(mocks.deleteResult), {
              select: () => Promise.resolve({ ...mocks.deleteResult, data: mocks.deleteResult.error ? null : mocks.returned }),
            })
          },
        }),
      }
    },
  }),
}))

import { deletePayrollPeriod } from '@/app/dashboard/admin/clients/payroll-periods/actions'

let consoleError: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.deleteResult.error = null
  mocks.returned = [{ id: 'p1' }]
  mocks.requireSectionEdit.mockResolvedValue({ ok: true })
})

afterEach(() => { consoleError.mockRestore() })

describe('deletePayrollPeriod', () => {
  it('resolves and revalidates the list when the delete succeeds', async () => {
    await expect(deletePayrollPeriod('p1')).resolves.toBeUndefined()
    expect(mocks.from).toHaveBeenCalledWith('payroll_periods')
    expect(mocks.eq).toHaveBeenCalledWith('id', 'p1')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/payroll-periods')
  })

  it('REJECTS and does not revalidate when RLS filters the delete to 0 rows (error is null, so success would be a lie)', async () => {
    mocks.returned = []
    const err = await deletePayrollPeriod('p1').then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/not found, or you do not have access to delete/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS with a short actionable message when the DB delete fails, and does not revalidate', async () => {
    mocks.deleteResult.error = { message: 'canceling statement due to statement timeout', code: '57014' }
    await expect(deletePayrollPeriod('p1')).rejects.toThrow(/Could not delete this payroll period/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('does not leak the raw database error text to the user', async () => {
    mocks.deleteResult.error = { message: 'canceling statement due to statement timeout' }
    const err = await deletePayrollPeriod('p1').then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toMatch(/statement timeout/)
  })

  it('a permission failure rejects with the neutral message (no "in use" claim, no raw DB text), logs the real error, and does not revalidate', async () => {
    // The only FK to payroll_periods (sa_payroll_dmcs) is ON DELETE CASCADE, so an FK violation cannot happen here.
    mocks.deleteResult.error = { message: 'permission denied for table payroll_periods', code: '42501' }
    const err = await deletePayrollPeriod('p1').then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('Could not delete this payroll period. Reload and try again.')
    expect((err as Error).message).not.toMatch(/permission denied|in use/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(consoleError.mock.calls[0])).toContain('permission denied for table payroll_periods')
  })

  it('a gate denial throws before touching the table', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    await expect(deletePayrollPeriod('p1')).rejects.toThrow('Read-only access')
    expect(mocks.from).not.toHaveBeenCalled()
  })
})
