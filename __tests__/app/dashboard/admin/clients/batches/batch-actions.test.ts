import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The billing / payroll batch actions are Promise<void> throwers and their clients toast success when
// they resolve. A failed write must REJECT with a neutral message — never the raw database text (the
// real error is logged server-side) — and must not revalidate. The one user-meaningful database
// failure (a duplicate batch number, 23505) keeps a specific friendly message.

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  writeResult: { error: null as null | { message: string; code?: string } },
  insert: vi.fn(),
  update: vi.fn(),
  del: vi.fn(),
  eq: vi.fn(),
  from: vi.fn(),
  requireSectionEdit: vi.fn(),
  logAuditEvent: vi.fn(),
  oldGrace: { value: null as number | null },
  beforeFails: { value: false },
  updatedRows: { value: [{ id: 'b1' }] as Array<{ id: string }> },
}))

vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.logAuditEvent,
  AUDIT_ACTIONS: { payroll: { batch: { grace_days_change: 'payroll.batch.grace_days_change' } } },
}))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.requireSectionEdit }))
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
              // payroll update chains .select('id') to see whether a row really changed
              return Object.assign(Promise.resolve(mocks.writeResult), {
                select: () => Promise.resolve({ data: mocks.updatedRows.value, error: mocks.writeResult.error }),
              })
            },
          }
        },
        // updatePayrollBatch reads the old close-grace value first (for the audit entry)
        select: () => ({ eq: () => ({ maybeSingle: async () => (mocks.beforeFails.value
          ? { data: null, error: { message: 'boom' } }
          : { data: { period_close_grace_days: mocks.oldGrace.value }, error: null }) }) }),
        delete: () => {
          mocks.del()
          return { eq: (...a: unknown[]) => { mocks.eq(...a); return Promise.resolve(mocks.writeResult) } }
        },
      }
    },
  }),
}))

import * as billing from '@/app/dashboard/admin/clients/batches/billing-actions'
import * as payroll from '@/app/dashboard/admin/clients/batches/payroll-actions'

const billingForm = () => {
  const fd = new FormData()
  fd.set('batch_number', '3'); fd.set('start_day', '5'); fd.set('end_day', '20'); fd.set('active', 'on')
  return fd
}
const payrollForm = () => {
  const fd = billingForm()
  fd.set('receive_hours_day', '22'); fd.set('release_pay_day', '25')
  return fd
}

const RAW = 'canceling statement due to statement timeout'
let consoleError: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.writeResult.error = null
  mocks.requireSectionEdit.mockResolvedValue({ ok: true })
  mocks.logAuditEvent.mockResolvedValue(undefined)
  mocks.oldGrace.value = null
  mocks.beforeFails.value = false
  mocks.updatedRows.value = [{ id: 'b1' }]
})
afterEach(() => { consoleError.mockRestore() })

const cases = [
  {
    kind: 'billing', table: 'billing_batches', label: 'billing batch', form: billingForm,
    add: billing.addBillingBatch, update: billing.updateBillingBatch, del: billing.deleteBillingBatch,
  },
  {
    kind: 'payroll', table: 'payroll_batches', label: 'payroll batch', form: payrollForm,
    add: payroll.addPayrollBatch, update: payroll.updatePayrollBatch, del: payroll.deletePayrollBatch,
  },
] as const

describe.each(cases)('$kind batch actions', ({ table, label, form, add, update, del }) => {
  const PATH = '/dashboard/admin/clients/batches'

  describe.each([
    ['add', () => add(form()), 'save'],
    ['update', () => update('b1', form()), 'save'],
    ['delete', () => del('b1'), 'delete'],
  ] as const)('%s', (name, run, verb) => {
    it('resolves, writes to the right table and revalidates when the write succeeds', async () => {
      await expect(run()).resolves.toBeUndefined()
      expect(mocks.from).toHaveBeenCalledWith(table)
      expect(mocks.revalidatePath).toHaveBeenCalledWith(PATH)
    })

    it('REJECTS with a neutral message (no raw DB text), logs the real error, and does not revalidate', async () => {
      mocks.writeResult.error = { message: RAW, code: '57014' }
      const err = await run().then(() => null, (e: unknown) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toBe(`Could not ${verb} this ${label}. Reload and try again.`)
      expect((err as Error).message).not.toMatch(/statement timeout/)
      expect(mocks.revalidatePath).not.toHaveBeenCalled()
      expect(consoleError).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(consoleError.mock.calls[0])).toContain(RAW)
    })

    it('a gate denial throws before touching the table', async () => {
      mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
      await expect(run()).rejects.toThrow('Read-only access')
      expect(mocks.from).not.toHaveBeenCalled()
    })
  })

  describe.each([
    ['add', () => add(form())],
    ['update', () => update('b1', form())],
  ] as const)('%s with a duplicate batch number', (name, run) => {
    it('keeps a specific friendly message for the unique violation (23505), still logs the real error, does not revalidate', async () => {
      mocks.writeResult.error = { message: 'duplicate key value violates unique constraint "x_batch_number_key"', code: '23505' }
      const err = await run().then(() => null, (e: unknown) => e)
      expect((err as Error).message).toBe(`A ${label} with that number already exists`)
      expect((err as Error).message).not.toMatch(/duplicate key|constraint/)
      expect(mocks.revalidatePath).not.toHaveBeenCalled()
      expect(consoleError).toHaveBeenCalledTimes(1)
    })
  })

  it('delete does not map 23505 (a delete cannot violate uniqueness): neutral message', async () => {
    mocks.writeResult.error = { message: 'weird', code: '23505' }
    await expect(del('b1')).rejects.toThrow(`Could not delete this ${label}. Reload and try again.`)
  })

  it('validation errors from the form (not the DB) pass through unchanged', async () => {
    const fd = form(); fd.set('end_day', '99')
    await expect(add(fd)).rejects.toThrow('End day must be between 1 and 31')
    expect(mocks.from).not.toHaveBeenCalled()
  })
})

// The per-batch override of the nightly payroll-period auto-close (payroll_batches.period_close_grace_days).
describe('payroll batch close-grace days', () => {
  const withGrace = (v?: string) => { const fd = payrollForm(); if (v !== undefined) fd.set('period_close_grace_days', v); return fd }

  it('allow: an admin with clients edit saves a whole-day override, and the audit entry carries old and new', async () => {
    mocks.oldGrace.value = 5
    await payroll.updatePayrollBatch('b1', withGrace('10'))
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ period_close_grace_days: 10 }))
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'payroll.batch.grace_days_change', resourceType: 'payroll_batch', resourceId: 'b1',
      metadata: expect.objectContaining({ old: 5, new: 10 }),
    }))
  })

  it('a blank input saves NULL (use the Settings default), not 0', async () => {
    mocks.oldGrace.value = 7
    await payroll.updatePayrollBatch('b1', withGrace(''))
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ period_close_grace_days: null }))
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ old: 7, new: null }) }))
  })

  it('an unchanged override writes no audit entry; a new batch with one is audited', async () => {
    await payroll.updatePayrollBatch('b1', withGrace(''))
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
    await payroll.addPayrollBatch(withGrace('3'))
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ period_close_grace_days: 3 }))
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ old: null, new: 3 }) }))
  })

  it('a failed read of the old value still audits a real change (old recorded as unknown), never skips it', async () => {
    mocks.beforeFails.value = true
    await payroll.updatePayrollBatch('b1', withGrace(''))
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ old: null, new: null, old_unknown: true }),
    }))
  })

  it('an update that matched no row (batch gone, or hidden by RLS) writes no audit entry', async () => {
    mocks.oldGrace.value = 5
    mocks.updatedRows.value = []
    await payroll.updatePayrollBatch('b1', withGrace('10'))
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('deny: an admin without clients edit writes and audits nothing', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    await expect(payroll.updatePayrollBatch('b1', withGrace('10'))).rejects.toThrow('Read-only access')
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it.each(['61', '-1', '2.5', 'abc'])('rejects %s instead of clamping it (whole days 0-60)', async (bad) => {
    await expect(payroll.updatePayrollBatch('b1', withGrace(bad))).rejects.toThrow(/between 0 and 60/)
    expect(mocks.update).not.toHaveBeenCalled()
  })
})
