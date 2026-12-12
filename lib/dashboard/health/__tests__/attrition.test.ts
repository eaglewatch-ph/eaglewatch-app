// lib/dashboard/health/__tests__/attrition.test.ts
import { describe, it, expect } from 'vitest'
import { buildAttritionMonths } from '../cards/attrition'

describe('buildAttritionMonths', () => {
  const today = '2026-06-10'

  const rows = [
    { end_date: '2026-05-10', exit_reason: 'resigned' },
    { end_date: '2026-05-20', exit_reason: 'dismissed' },
    { end_date: '2026-04-15', exit_reason: 'backout' },
    { end_date: '2026-04-01', exit_reason: 'awol_permanent' },
    { end_date: '2026-03-05', exit_reason: 'deceased' },
    // unknown_legacy — should be excluded
    { end_date: '2026-05-01', exit_reason: 'unknown_legacy' },
    // null exit_reason — should be excluded
    { end_date: '2026-05-01', exit_reason: null },
    // null end_date — should be excluded
    { end_date: null, exit_reason: 'resigned' },
  ]

  it('returns exactly 6 month buckets', () => {
    const months = buildAttritionMonths(rows, today)
    expect(months).toHaveLength(6)
  })
  it('buckets are sorted chronologically oldest → newest', () => {
    const months = buildAttritionMonths(rows, today)
    for (let i = 1; i < months.length; i++) {
      expect(months[i].month >= months[i - 1].month).toBe(true)
    }
  })
  it('excludes unknown_legacy and null exit_reason', () => {
    const months = buildAttritionMonths(rows, today)
    const mayBucket = months.find(m => m.month === '2026-05')
    // 2 valid rows (resigned + dismissed), not the unknown_legacy or null
    expect(mayBucket!.resigned + mayBucket!.dismissed).toBe(2)
  })
  it('counts resigned correctly in 2026-05', () => {
    const months = buildAttritionMonths(rows, today)
    const may = months.find(m => m.month === '2026-05')
    expect(may?.resigned).toBe(1)
  })
  it('counts dismissed correctly in 2026-05', () => {
    const months = buildAttritionMonths(rows, today)
    const may = months.find(m => m.month === '2026-05')
    expect(may?.dismissed).toBe(1)
  })
  it('zero-fills months with no exits', () => {
    const months = buildAttritionMonths(rows, today)
    const juneBucket = months.find(m => m.month === '2026-06')
    expect(juneBucket).toBeDefined()
    expect(juneBucket!.resigned).toBe(0)
    expect(juneBucket!.dismissed + juneBucket!.backout + juneBucket!.awol_permanent + juneBucket!.deceased).toBe(0)
  })
  it('computes totalLast6Mo excluding unknown_legacy', () => {
    const total = buildAttritionMonths(rows, today).reduce(
      (s, m) => s + m.resigned + m.dismissed + m.backout + m.awol_permanent + m.deceased, 0,
    )
    // Valid rows: resigned(1), dismissed(1), backout(1), awol_permanent(1), deceased(1)
    expect(total).toBe(5)
  })
})

describe('buildAttritionMonths — duplicate terminal closes', () => {
  // Live data carries a few guards whose stint was closed twice, a day apart,
  // by a bulk close-out that ran on two consecutive days. Counting raw rows
  // reported them as leaving twice.
  it('counts one exit per guard when the same stint was closed twice', () => {
    const rows = [
      { employee_id: 'g1', end_date: '2026-05-29', exit_reason: 'resigned' },
      { employee_id: 'g1', end_date: '2026-05-30', exit_reason: 'resigned' },
    ]
    const months = buildAttritionMonths(rows, '2026-07-27')
    const may = months.find(m => m.month === '2026-05')
    expect(may?.resigned).toBe(1)
  })

  it('keeps the LATEST close, matching lostRows', () => {
    // Closes straddle a month boundary — the later one decides the bucket.
    const rows = [
      { employee_id: 'g1', end_date: '2026-05-31', exit_reason: 'resigned' },
      { employee_id: 'g1', end_date: '2026-06-01', exit_reason: 'resigned' },
    ]
    const months = buildAttritionMonths(rows, '2026-07-27')
    expect(months.find(m => m.month === '2026-05')?.resigned).toBe(0)
    expect(months.find(m => m.month === '2026-06')?.resigned).toBe(1)
  })

  it('still counts distinct guards separately', () => {
    const rows = [
      { employee_id: 'g1', end_date: '2026-05-29', exit_reason: 'resigned' },
      { employee_id: 'g2', end_date: '2026-05-29', exit_reason: 'resigned' },
      { employee_id: 'g3', end_date: '2026-05-29', exit_reason: 'dismissed' },
    ]
    const months = buildAttritionMonths(rows, '2026-07-27')
    const may = months.find(m => m.month === '2026-05')
    expect(may?.resigned).toBe(2)
    expect(may?.dismissed).toBe(1)
  })

  it('leaves rows without an employee_id alone rather than collapsing them', () => {
    const rows = [
      { end_date: '2026-05-29', exit_reason: 'resigned' },
      { end_date: '2026-05-30', exit_reason: 'resigned' },
    ]
    const months = buildAttritionMonths(rows, '2026-07-27')
    expect(months.find(m => m.month === '2026-05')?.resigned).toBe(2)
  })
})
