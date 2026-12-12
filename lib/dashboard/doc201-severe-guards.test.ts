import { describe, it, expect } from 'vitest'
import { getSevereDoc201Guards, DOC201_SEVERE_DOCS_THRESHOLD } from './doc201-severe-guards'

const row = (over: Record<string, unknown> = {}) => ({
  employee_id: 'g1', full_name: 'Dela Cruz, Juan M.', guard_code: 'EW-001',
  detachment_id: 'd1', detachment_name: 'UP-Ayala TechnoHub',
  employee_status: 'on_duty', severe_docs: 5, worst_days_overdue: 1200, ...over,
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fakeSupabase = (data: unknown, error: unknown = null): any => ({
  rpc: async () => ({ data, error }),
})

describe('getSevereDoc201Guards', () => {
  it('reshapes RPC rows to camelCase', async () => {
    const out = await getSevereDoc201Guards(fakeSupabase([row()]), '2026-07-26')
    expect(out).toEqual([{
      employeeId: 'g1', fullName: 'Dela Cruz, Juan M.', guardCode: 'EW-001',
      detachmentId: 'd1', detachmentName: 'UP-Ayala TechnoHub',
      employeeStatus: 'on_duty', severeDocs: 5, worstDaysOverdue: 1200,
    }])
  })

  it('coerces numeric strings (bigint arrives as text over PostgREST)', async () => {
    const out = await getSevereDoc201Guards(fakeSupabase([row({ severe_docs: '5' })]), '2026-07-26')
    expect(out[0].severeDocs).toBe(5)
  })

  it('preserves a null guard_code and a null detachment', async () => {
    const out = await getSevereDoc201Guards(
      fakeSupabase([row({ guard_code: null, detachment_id: null, detachment_name: 'Unassigned' })]),
      '2026-07-26',
    )
    expect(out[0].guardCode).toBeNull()
    expect(out[0].detachmentId).toBeNull()
    expect(out[0].detachmentName).toBe('Unassigned')
  })

  it('returns an empty array when the RPC yields nothing', async () => {
    expect(await getSevereDoc201Guards(fakeSupabase(null), '2026-07-26')).toEqual([])
  })

  it('throws on RPC error so the rule can mark itself unavailable', async () => {
    await expect(
      getSevereDoc201Guards(fakeSupabase(null, { message: 'boom' }), '2026-07-26'),
    ).rejects.toThrow(/doc201_severe_by_guard/)
  })

  it('passes today and the threshold through to the RPC', async () => {
    const calls: unknown[] = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const spy: any = { rpc: async (fn: string, args: unknown) => { calls.push([fn, args]); return { data: [], error: null } } }
    await getSevereDoc201Guards(spy, '2026-07-26')
    expect(calls).toEqual([['doc201_severe_by_guard', { p_today: '2026-07-26', p_min_severe: 5 }]])
  })

  it('defaults the threshold to 5', () => {
    expect(DOC201_SEVERE_DOCS_THRESHOLD).toBe(5)
  })
})
