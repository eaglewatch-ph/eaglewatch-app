import { describe, it, expect } from 'vitest'
import { foldUnsignedDmc, UNSIGNED_DMC_FROM, type FoldInput } from '../unsigned-dmc-fold'

const TODAY = '2026-12-30'
const store = (id: string, over: Partial<FoldInput['stores'][number]> = {}) => ({
  id, name: `Store ${id}`, status: 'operational', end_date: null, start_date: null, batch_id: 'b1', client_id: 'c1', client_name: 'McDonalds', ...over,
})
const period = (code: string, start: string, end: string, over: Partial<FoldInput['periods'][number]> = {}) => ({
  id: `p-${code}`, batch_id: 'b1', period_code: code, start_date: start, end_date: end, status: 'closed', dmc_submission_date: '2026-12-25', ...over,
})
const input = (over: Partial<FoldInput> = {}): FoldInput => ({
  stores: [store('d1')], periods: [period('2426', '2026-12-07', '2026-12-21')], docs: [], closures: [], saByDet: new Map(), ...over,
})

describe('foldUnsignedDmc', () => {
  it('lists a served store that never printed a DMC as not_saved (a list built from documents would miss it)', () => {
    const rows = foldUnsignedDmc(input(), TODAY)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ detachmentId: 'd1', periodCode: '2426', status: 'not_saved', dueDate: '2026-12-25', overdue: true })
  })

  it('a signed live payroll doc hides the row; a signed billing doc, an unsigned doc and a voided signed doc do not', () => {
    const doc = (over: object) => ({ detachment_id: 'd1', client_id: 'c1', period_code: '2426', period_start: '2026-12-07', period_end: '2026-12-21', period_type: 'payroll', signed_at: '2026-12-22T01:00:00Z', voided_at: null, ...over })
    expect(foldUnsignedDmc(input({ docs: [doc({})] }), TODAY)).toHaveLength(0)
    expect(foldUnsignedDmc(input({ docs: [doc({ period_type: 'billing' })] }), TODAY)[0].status).toBe('not_saved')
    expect(foldUnsignedDmc(input({ docs: [doc({ signed_at: null })] }), TODAY)[0].status).toBe('awaiting_signature')
    expect(foldUnsignedDmc(input({ docs: [doc({ voided_at: '2026-12-23T01:00:00Z' })] }), TODAY)[0].status).toBe('not_saved')
  })

  it('a copy signed for the old dates does not clear a period whose end date was later moved with the code kept', () => {
    const signedOld = { detachment_id: 'd1', client_id: 'c1', period_code: '2426', period_start: '2026-12-07', period_end: '2026-12-21', period_type: 'payroll', signed_at: '2026-12-22T01:00:00Z', voided_at: null }
    const moved = period('2426', '2026-12-07', '2026-12-22')
    expect(foldUnsignedDmc(input({ periods: [moved], docs: [signedOld] }), TODAY)[0]).toMatchObject({ periodCode: '2426', status: 'not_saved' })
  })

  it('a copy signed for another client does not clear the row (the store was moved to a new client, batch kept)', () => {
    const other = { detachment_id: 'd1', client_id: 'c-other', period_code: '2426', period_start: '2026-12-07', period_end: '2026-12-21', period_type: 'payroll', signed_at: '2026-12-22T01:00:00Z', voided_at: null }
    expect(foldUnsignedDmc(input({ docs: [other] }), TODAY)[0]).toMatchObject({ detachmentId: 'd1', status: 'not_saved' })
  })

  it('a store that starts mid-period and was closed from its start day to the period end was never served in the period', () => {
    const s = store('d4', { start_date: '2026-12-15' })
    const closures = [{ detachment_id: 'd4', closed_from: '2026-12-15', closed_to: '2026-12-21' }]
    expect(foldUnsignedDmc(input({ stores: [s], closures }), TODAY)).toHaveLength(0)
  })

  it('skips a period that ended before the store started service, keeps one it started inside', () => {
    const late = store('d2', { start_date: '2026-12-22' })
    const mid = store('d3', { start_date: '2026-12-15' })
    const ids = foldUnsignedDmc(input({ stores: [late, mid] }), TODAY).map((r) => r.detachmentId)
    expect(ids).toEqual(['d3'])
  })

  it('skips a period an active (reopened) store was closed throughout, keeps one it was open part of', () => {
    const closures = [{ detachment_id: 'd1', closed_from: '2026-12-01', closed_to: '2026-12-21' }]
    expect(foldUnsignedDmc(input({ closures }), TODAY)).toHaveLength(0)
    const partly = [{ detachment_id: 'd1', closed_from: '2026-12-01', closed_to: '2026-12-10' }]
    expect(foldUnsignedDmc(input({ closures: partly }), TODAY)).toHaveLength(1)
  })

  it('leaves out a terminated store that was not served in the period, keeps one that was', () => {
    const gone = store('d2', { status: 'terminated', end_date: '2026-11-30' })
    const late = store('d3', { status: 'terminated', end_date: '2026-12-10' })
    const ids = foldUnsignedDmc(input({ stores: [store('d1'), gone, late] }), TODAY).map((r) => r.detachmentId)
    expect(ids).toEqual(expect.arrayContaining(['d1', 'd3']))
    expect(ids).not.toContain('d2')
  })

  it('leaves out a period that started before the launch date, and an open period is period_open', () => {
    const before = period('2326', '2026-11-22', '2026-12-06')
    expect(foldUnsignedDmc(input({ periods: [before] }), TODAY)).toHaveLength(0)
    expect(UNSIGNED_DMC_FROM).toBe('2026-12-07')
    const open = period('2426', '2026-12-07', '2026-12-21', { status: 'open' })
    expect(foldUnsignedDmc(input({ periods: [open] }), TODAY)[0].status).toBe('period_open')
  })

  it('sorts overdue rows first, then by due date, store name and period code, a missing due date last', () => {
    const periods = [
      period('2626', '2027-01-06', '2027-01-09', { dmc_submission_date: null }),
      period('2526', '2026-12-22', '2027-01-05', { dmc_submission_date: '2027-01-12' }),
      period('2426', '2026-12-07', '2026-12-21', { dmc_submission_date: '2026-12-29' }),
    ]
    const rows = foldUnsignedDmc(input({ stores: [store('b', { name: 'B' }), store('a', { name: 'A' })], periods }), '2027-01-10')
    expect(rows.map((r) => `${r.detachmentName}:${r.periodCode}:${r.overdue}`)).toEqual([
      'A:2426:true', 'B:2426:true', 'A:2526:false', 'B:2526:false', 'A:2626:false', 'B:2626:false',
    ])
  })
})
