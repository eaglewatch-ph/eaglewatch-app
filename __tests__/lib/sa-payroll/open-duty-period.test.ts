// resolveRequestedPeriod against the in-memory double (Task 5S)
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { resolveRequestedPeriod } from '@/lib/sa-payroll/open-duty-period'
import { uuid, twinRows } from './helpers/sa-windows'

vi.spyOn(console, 'error').mockImplementation(() => {})
const setup = async (extra: Parameters<typeof memorySupabase>[1] = {}) => {
  const db = memorySupabase({ payroll_periods: [...twinRows(30), { id: uuid(900), period_code: 'x', start_date: '2026-05-10', end_date: '2026-05-20', dmc_submission_date: null, payroll_batches: { batch_number: 2 } }] }, extra)
  const all = await readSaPeriods(db.client)
  if (!all.ok) throw new Error('expected ok')
  return { db, all: all.periods }
}

describe('resolveRequestedPeriod', () => {
  it('a NONCANONICAL twin id resolves to the canonical period (it is not in the deduped list)', async () => {
    const { db, all } = await setup()
    expect(all.some((p) => p.id === uuid(113))).toBe(false)             // the premise: the deduped list cannot contain it
    expect(await resolveRequestedPeriod(db.client, uuid(113), all)).toMatchObject({ status: 'found', period: { id: uuid(13) } })
  })
  it('a canonical id resolves without any read', async () => {
    const { db, all } = await setup()
    const before = db.calls.length
    expect(await resolveRequestedPeriod(db.client, uuid(3), all)).toMatchObject({ status: 'found', period: { id: uuid(3) } })
    expect(db.calls.length).toBe(before)
  })
  it('unknown / malformed / non-SA-window ids are "unknown" — and a malformed id issues no query', async () => {
    const { db, all } = await setup()
    expect(await resolveRequestedPeriod(db.client, uuid(777), all)).toEqual({ status: 'unknown' })
    const before = db.calls.length
    expect(await resolveRequestedPeriod(db.client, 'not-a-uuid', all)).toEqual({ status: 'unknown' })
    expect(db.calls.length).toBe(before)
    expect(await resolveRequestedPeriod(db.client, uuid(900), all)).toEqual({ status: 'unknown' })   // a payroll period that is not an SA window
  })
  it('a failed lookup is "unavailable", never "unknown"', async () => {
    const { db, all } = await setup({ fail: [{ table: 'payroll_periods', when: ({ filters }) => filters.some(([op, a]) => op === 'eq' && a[0] === 'id') }] })
    expect(await resolveRequestedPeriod(db.client, uuid(113), all)).toEqual({ status: 'unavailable' })
  })
  it('a LOST lookup (status 0, no error) is "unavailable", never "unknown"', async () => {
    const { db, all } = await setup({ fail: [{ table: 'payroll_periods', lost: true, when: ({ filters }) => filters.some(([op, a]) => op === 'eq' && a[0] === 'id') }] })
    expect(await resolveRequestedPeriod(db.client, uuid(113), all)).toEqual({ status: 'unavailable' })
  })
})
