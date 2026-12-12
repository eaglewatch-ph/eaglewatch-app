import { describe, it, expect } from 'vitest'
import { monthKeysFrom, shapeDueByMonth } from './due-by-month'

describe('monthKeysFrom', () => {
  it('generates N consecutive YYYY-MM keys starting at the from-date month', () => {
    expect(monthKeysFrom('2026-08-05', 3)).toEqual(['2026-08', '2026-09', '2026-10'])
  })
  it('rolls across a year boundary', () => {
    expect(monthKeysFrom('2026-11-20', 4)).toEqual(['2026-11', '2026-12', '2027-01', '2027-02'])
  })
})

describe('shapeDueByMonth', () => {
  const rows = [
    { month: 'overdue', doc_key: 'chest_xray', due_count: 900 },
    { month: 'overdue', doc_key: 'lesc', due_count: 5 },
    { month: '2026-08', doc_key: 'chest_xray', due_count: 120 },
    { month: '2026-09', doc_key: 'medical_cert', due_count: 40 },
    { month: '2026-09', doc_key: 'chest_xray', due_count: 200 },
  ]

  it('zero-fills all requested months and totals per bucket', () => {
    const out = shapeDueByMonth(rows, '2026-08-05', 3)
    expect(out.months.map((m) => m.month)).toEqual(['2026-08', '2026-09', '2026-10'])
    expect(out.months[0]).toEqual({ month: '2026-08', total: 120, perType: { chest_xray: 120 } })
    expect(out.months[1].total).toBe(240)
    expect(out.months[2]).toEqual({ month: '2026-10', total: 0, perType: {} })
    expect(out.overdue.total).toBe(905)
    expect(out.overdue.perType).toEqual({ chest_xray: 900, lesc: 5 })
  })

  it('drops rows with unknown doc keys or out-of-range months', () => {
    const out = shapeDueByMonth(
      [
        { month: '2026-08', doc_key: 'not_a_key', due_count: 7 },
        { month: '2030-01', doc_key: 'chest_xray', due_count: 7 },
      ],
      '2026-08-05',
      3,
    )
    expect(out.months[0].total).toBe(0)
    expect(out.overdue.total).toBe(0)
  })
})
