import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// updatePayrollPeriod / closePayrollPeriod / reopenPayrollPeriod are Promise<void> throwers and their
// client toasts success when they resolve, so a failed DB write must REJECT — with a neutral message,
// never the raw database text (the real error is logged server-side).

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  writeResult: { error: null as null | { message: string; code?: string } },
  // rows a `.update().eq().select('id')` returns; [] models RLS filtering the UPDATE to 0 rows
  returned: [{ id: 'p1' }] as { id: string }[],
  audit: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  eq: vi.fn(),
  from: vi.fn(),
  requireSectionEdit: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.requireSectionEdit }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      mocks.from(table)
      return {
        insert: (payload: unknown) => { mocks.insert(payload); return Promise.resolve(mocks.writeResult) },
        update: (payload: unknown) => {
          mocks.update(payload)
          return {
            eq: (...a: unknown[]) => {
              mocks.eq(...a)
              return Object.assign(Promise.resolve(mocks.writeResult), {
                select: () => Promise.resolve({ ...mocks.writeResult, data: mocks.writeResult.error ? null : mocks.returned }),
              })
            },
          }
        },
      }
    },
  }),
}))

import {
  addPayrollPeriod, updatePayrollPeriod, closePayrollPeriod, reopenPayrollPeriod,
} from '@/app/dashboard/admin/clients/payroll-periods/actions'

const form = () => {
  const fd = new FormData()
  fd.set('period_code', '0126')
  fd.set('original_period_code', '0126') // the edit form sends the code it was opened with (R5-B3)
  fd.set('start_date', '2026-01-01')
  fd.set('end_date', '2026-01-15')
  fd.set('batch_id', 'batch-1')
  fd.set('status', 'open')
  return fd
}

const NEUTRAL = 'Could not save this payroll period. Reload and try again.'
const RAW = 'new row for relation "payroll_periods" violates check constraint "payroll_periods_dates_check"'

let consoleError: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.writeResult.error = null
  mocks.returned = [{ id: 'p1' }]
  mocks.audit.mockResolvedValue(undefined)
  mocks.requireSectionEdit.mockResolvedValue({ ok: true })
})
afterEach(() => { consoleError.mockRestore() })

describe('addPayrollPeriod', () => {
  it('resolves, inserts the parsed fields and revalidates the list when the insert succeeds', async () => {
    await expect(addPayrollPeriod(form())).resolves.toBeUndefined()
    expect(mocks.from).toHaveBeenCalledWith('payroll_periods')
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ period_code: '0126', batch_id: 'batch-1' }))
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/payroll-periods')
  })

  it('REJECTS with a neutral message (no raw DB text), logs the real error, and does not revalidate', async () => {
    mocks.writeResult.error = { message: RAW, code: '23514' }
    const err = await addPayrollPeriod(form()).then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe(NEUTRAL)
    expect((err as Error).message).not.toMatch(/violates|check constraint|payroll_periods_dates_check/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(consoleError.mock.calls[0])).toContain('payroll_periods_dates_check')
  })

  it('missing required fields still throws our own validation message, before touching the table', async () => {
    const fd = form(); fd.set('period_code', '')
    await expect(addPayrollPeriod(fd)).rejects.toThrow('Batch, period code, start date, and end date are required')
    expect(mocks.from).not.toHaveBeenCalled()
  })
})

describe('updatePayrollPeriod', () => {
  it('resolves, writes the parsed fields and revalidates the list when the update succeeds', async () => {
    await expect(updatePayrollPeriod('p1', form())).resolves.toBeUndefined()
    expect(mocks.from).toHaveBeenCalledWith('payroll_periods')
    // the submitted code equals the one the form was opened with ('0126'), so it is not written back (PR #3294 R4-B4)
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ batch_id: 'batch-1' }))
    expect(mocks.update.mock.calls[0][0]).not.toHaveProperty('period_code')
    expect(mocks.eq).toHaveBeenCalledWith('id', 'p1')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/payroll-periods')
  })

  it('REJECTS with the neutral message (no raw DB text), logs the real error, and does not revalidate', async () => {
    mocks.writeResult.error = { message: RAW, code: '23514' }
    const err = await updatePayrollPeriod('p1', form()).then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe(NEUTRAL)
    expect((err as Error).message).not.toMatch(/violates|check constraint|payroll_periods_dates_check/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(consoleError.mock.calls[0])).toContain('payroll_periods_dates_check')
  })

  it('REJECTS and does not revalidate when RLS filters the update to 0 rows (error is null, so "saved" would be a lie)', async () => {
    mocks.returned = []
    const err = await updatePayrollPeriod('p1', form()).then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/not found, or you do not have access to save/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('a gate denial throws before touching the table', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    await expect(updatePayrollPeriod('p1', form())).rejects.toThrow('Read-only access')
    expect(mocks.from).not.toHaveBeenCalled()
  })
})

describe.each([
  ['closePayrollPeriod', closePayrollPeriod, 'closed', 'Could not close this payroll period. Reload and try again.'],
  ['reopenPayrollPeriod', reopenPayrollPeriod, 'open', 'Could not reopen this payroll period. Reload and try again.'],
] as const)('%s', (name, action, status, message) => {
  it(`resolves, sets status "${status}" and revalidates when the update succeeds`, async () => {
    await expect(action('p1')).resolves.toBeUndefined()
    expect(mocks.update).toHaveBeenCalledWith({ status })
    expect(mocks.eq).toHaveBeenCalledWith('id', 'p1')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/payroll-periods')
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  it('REJECTS and writes NO audit row when RLS filters the update to 0 rows (error is null, so success would be a lie)', async () => {
    mocks.returned = []
    const err = await action('p1').then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/not found, or you do not have access/)
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS with a neutral message when the DB update fails (the client toasts success on resolve), logs the real error, and does not revalidate', async () => {
    mocks.writeResult.error = { message: 'permission denied for table payroll_periods', code: '42501' }
    const err = await action('p1').then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe(message)
    expect((err as Error).message).not.toMatch(/permission denied/)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(consoleError.mock.calls[0])).toContain('permission denied for table payroll_periods')
  })
})
