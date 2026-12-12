// lib/doc201/expired-history.test.ts
import { describe, it, expect } from 'vitest'
import { DOC201_GRID_KEYS, DOC201_LESC_KEY } from './expiry'
import { DOC201_CLINIC_KEYS } from './chase-routes'
import {
  monthSpanInclusive,
  shapeExpiredHistory,
  DOC201_HISTORY_EXACT_FROM_MONTH,
  sliceExpiredHistory,
  frozenMonthTitle,
  orderExpiredHistoryRows,
  expiredHistoryYears,
  defaultExpiredHistoryYear,
  parseExpiredHistoryYear,
  isExplicitExpiredHistoryYear,
  sliceExpiredHistoryYear,
  type ExpiredHistoryRpcRow,
} from './expired-history'

describe('monthSpanInclusive', () => {
  it('counts whole months inclusive of both ends', () => {
    expect(monthSpanInclusive('2026-01-01', '2026-08-24')).toBe(8)
    expect(monthSpanInclusive('2026-01-01', '2026-01-15')).toBe(1)
    expect(monthSpanInclusive('2025-11-01', '2026-02-01')).toBe(4)
  })

  it('returns 0 when from is after to', () => {
    expect(monthSpanInclusive('2026-09-01', '2026-08-24')).toBe(0)
  })
})

describe('shapeExpiredHistory', () => {
  const rows: ExpiredHistoryRpcRow[] = [
    { month: '2026-01', doc_key: 'nbi_clearance', expired_count: 10 },
    { month: '2026-01', doc_key: 'lesc', expired_count: 6 },
    { month: '2026-02', doc_key: 'nbi_clearance', expired_count: 12 },
    { month: '2026-02', doc_key: 'drug_test', expired_count: 3 },
  ]

  it('builds a zero-filled matrix in DOC201_GRID_KEYS order with column totals', () => {
    const data = shapeExpiredHistory(rows, '2026-01-01', '2026-02-15')
    expect(data.months).toEqual(['2026-01', '2026-02'])
    expect(data.rows.map((r) => r.docKey)).toEqual([...DOC201_GRID_KEYS])
    const byKey = Object.fromEntries(data.rows.map((r) => [r.docKey, r.counts]))
    expect(byKey.nbi_clearance).toEqual([10, 12])
    expect(byKey.drug_test).toEqual([0, 3])
    expect(byKey.lesc).toEqual([6, 0])
    expect(byKey.neuro_psych).toEqual([0, 0]) // absent type still renders, zero-filled
    expect(data.totals).toEqual([16, 15])
  })

  it('drops unknown doc keys and out-of-range months', () => {
    const noisy: ExpiredHistoryRpcRow[] = [
      ...rows,
      { month: '2026-01', doc_key: 'security_license', expired_count: 99 },
      { month: '2025-12', doc_key: 'nbi_clearance', expired_count: 99 },
    ]
    const data = shapeExpiredHistory(noisy, '2026-01-01', '2026-02-15')
    expect(data.totals).toEqual([16, 15])
  })

  it('renders an all-zero table when the RPC returns nothing', () => {
    const data = shapeExpiredHistory([], '2026-01-01', '2026-03-01')
    expect(data.months).toHaveLength(3)
    expect(data.rows).toHaveLength(DOC201_GRID_KEYS.length)
    expect(data.totals).toEqual([0, 0, 0])
  })

  it('carries frozen months that sit on the axis and drops stray ones', () => {
    const data = shapeExpiredHistory(rows, '2026-01-01', '2026-02-15', {
      '2026-01': '2026-02-01T00:10:00Z',
      '2025-12': '2026-01-01T00:10:00Z', // before the axis
      '2026-03': '2026-04-01T00:10:00Z', // after the axis
    })
    expect(data.frozenMonths).toEqual({ '2026-01': '2026-02-01T00:10:00Z' })
  })

  it('carries the list markers of frozen months on the axis only (an unfrozen or stray marker is dropped)', () => {
    const data = shapeExpiredHistory(rows, '2026-01-01', '2026-03-15', { '2026-01': '2026-02-01T00:10:00Z', '2026-02': '2026-03-01T00:10:00Z' }, {
      '2026-01': 'complete', '2026-02': 'unavailable', '2026-03': 'complete', '2025-12': 'complete',
    })
    expect(data.detailMonths).toEqual({ '2026-01': 'complete', '2026-02': 'unavailable' })
    expect(shapeExpiredHistory(rows, '2026-01-01', '2026-02-15').detailMonths).toEqual({})
  })

  it('defaults to none frozen', () => {
    expect(shapeExpiredHistory(rows, '2026-01-01', '2026-02-15').frozenMonths).toEqual({})
  })

  it('exact-from boundary is a month the section can compare against', () => {
    // The footnote logic keys on plain string comparison of 'YYYY-MM'.
    expect('2026-06' < DOC201_HISTORY_EXACT_FROM_MONTH).toBe(true)
    expect('2026-07' < DOC201_HISTORY_EXACT_FROM_MONTH).toBe(false)
  })
})

describe('frozenMonthTitle', () => {
  it('names the Manila calendar date the month was frozen', () => {
    // 16:30 UTC on 31 Jul is already 1 Aug in Manila.
    expect(frozenMonthTitle('2026-07-31T16:30:00Z')).toBe('Frozen 1 Aug 2026 — this month no longer changes')
    expect(frozenMonthTitle('2026-02-03T02:00:00Z')).toBe('Frozen 3 Feb 2026 — this month no longer changes')
  })
})

describe('sliceExpiredHistory', () => {
  const data = shapeExpiredHistory(
    [
      { month: '2026-07', doc_key: 'medical_cert', expired_count: 10 },
      { month: '2026-07', doc_key: 'nbi_clearance', expired_count: 5 },
      { month: '2026-08', doc_key: 'medical_cert', expired_count: 12 },
      { month: '2026-08', doc_key: 'nbi_clearance', expired_count: 3 },
    ],
    '2026-07-01',
    '2026-08-25',
  )

  it('returns the data untouched when nothing is narrowed', () => {
    expect(sliceExpiredHistory(data, null)).toBe(data)
    expect(sliceExpiredHistory(data, undefined)).toBe(data)
  })

  it('re-sums Total over only the selected doc types', () => {
    expect(data.totals).toEqual([15, 15])
    const clinic = sliceExpiredHistory(data, DOC201_CLINIC_KEYS)
    expect(clinic.totals).toEqual([10, 12])
    expect(clinic.rows.map((r) => r.docKey)).toEqual([...DOC201_CLINIC_KEYS])
  })

  it('carries the frozen months through the narrowing', () => {
    const frozen = shapeExpiredHistory([], '2026-07-01', '2026-08-25', { '2026-07': '2026-08-01T00:10:00Z' })
    expect(sliceExpiredHistory(frozen, DOC201_CLINIC_KEYS).frozenMonths).toEqual({ '2026-07': '2026-08-01T00:10:00Z' })
  })

  it('carries the list markers through the narrowing (a clinic-docs view must still link)', () => {
    const marked = shapeExpiredHistory([], '2026-11-01', '2026-12-05', { '2026-11': '2026-12-01T00:20:00Z' }, { '2026-11': 'complete' })
    expect(sliceExpiredHistory(marked, DOC201_CLINIC_KEYS).detailMonths).toEqual({ '2026-11': 'complete' })
  })

  it('keeps the month axis identical so the Change row still lines up', () => {
    const clinic = sliceExpiredHistory(data, DOC201_CLINIC_KEYS)
    expect(clinic.months).toEqual(data.months)
  })

  it('sums to zero, not to nothing, for a type with no backlog', () => {
    const licence = sliceExpiredHistory(data, [DOC201_LESC_KEY])
    expect(licence.totals).toEqual([0, 0])
    expect(licence.rows).toHaveLength(1)
  })
})

describe('orderExpiredHistoryRows', () => {
  it('reorders rows to the given order without touching totals', () => {
    const data = shapeExpiredHistory([{ month: '2026-07', doc_key: 'drug_test', expired_count: 3 }], '2026-07-01', '2026-07-20')
    const out = orderExpiredHistoryRows(data, ['drug_test', 'lesc'])
    expect(out.rows.map((r) => r.docKey).slice(0, 2)).toEqual(['drug_test', 'lesc'])
    expect(out.rows).toHaveLength(data.rows.length)
    expect(out.totals).toEqual(data.totals)
  })
})

describe('expired-history year helpers', () => {
  const rpc: ExpiredHistoryRpcRow[] = [
    { month: '2026-11', doc_key: 'nbi_clearance', expired_count: 10 },
    { month: '2026-12', doc_key: 'nbi_clearance', expired_count: 12 },
    { month: '2027-01', doc_key: 'nbi_clearance', expired_count: 15 },
    { month: '2027-02', doc_key: 'nbi_clearance', expired_count: 14 },
  ]
  const frozen = { '2026-11': '2026-12-01T00:10:00Z', '2026-12': '2027-01-01T00:10:00Z' }
  const data = shapeExpiredHistory(rpc, '2026-11-01', '2027-02-10', frozen)

  it('lists distinct years ascending', () => {
    expect(expiredHistoryYears(data)).toEqual(['2026', '2027'])
  })

  it('defaults to the year of today, else the latest year', () => {
    expect(defaultExpiredHistoryYear(data, '2026-12-05')).toBe('2026')
    expect(defaultExpiredHistoryYear(data, '2031-01-05')).toBe('2027')
    expect(defaultExpiredHistoryYear({ months: [] }, '2026-01-05')).toBe('')
  })

  it('parses ?hy= falling back to the default for absent or invalid values', () => {
    expect(parseExpiredHistoryYear('2026', data, '2027-02-10')).toBe('2026')
    expect(parseExpiredHistoryYear(undefined, data, '2027-02-10')).toBe('2027')
    expect(parseExpiredHistoryYear('1999', data, '2027-02-10')).toBe('2027')
    expect(parseExpiredHistoryYear('abc', data, '2027-02-10')).toBe('2027')
  })

  it('treats ?hy= as an explicit choice only when it names a year on the axis', () => {
    expect(isExplicitExpiredHistoryYear('2026', data)).toBe(true)
    expect(isExplicitExpiredHistoryYear('2027', data)).toBe(true)
    expect(isExplicitExpiredHistoryYear(undefined, data)).toBe(false)
    expect(isExplicitExpiredHistoryYear('1999', data)).toBe(false)
    expect(isExplicitExpiredHistoryYear('abc', data)).toBe(false)
    expect(isExplicitExpiredHistoryYear('2027', null)).toBe(false)
  })

  it('slices a year; January compares to the prior December via priorTotal', () => {
    const y = sliceExpiredHistoryYear(data, '2027')
    expect(y.months).toEqual(['2027-01', '2027-02'])
    expect(y.totals).toEqual([15, 14])
    expect(y.priorTotal).toBe(12)
    expect(y.rows.every((r) => r.counts.length === 2)).toBe(true)
    expect(y.rows.find((r) => r.docKey === 'nbi_clearance')!.counts).toEqual([15, 14])
  })

  it('slices the list markers to the year', () => {
    const marked = shapeExpiredHistory([], '2026-11-01', '2027-02-10', { '2026-11': '2026-12-01T00:20:00Z', '2027-01': '2027-02-01T00:20:00Z' }, { '2026-11': 'complete', '2027-01': 'unavailable' })
    expect(sliceExpiredHistoryYear(marked, '2026').detailMonths).toEqual({ '2026-11': 'complete' })
    expect(sliceExpiredHistoryYear(marked, '2027').detailMonths).toEqual({ '2027-01': 'unavailable' })
  })

  it('slices frozenMonths to the year', () => {
    expect(sliceExpiredHistoryYear(data, '2026').frozenMonths).toEqual(frozen)
    expect(sliceExpiredHistoryYear(data, '2027').frozenMonths).toEqual({})
  })

  it('the first year of the axis has no prior total', () => {
    const y = sliceExpiredHistoryYear(data, '2026')
    expect(y.months).toEqual(['2026-11', '2026-12'])
    expect(y.priorTotal).toBeNull()
  })

  it('single-year data returns the whole series with a null prior', () => {
    const one = shapeExpiredHistory(rpc.slice(2), '2027-01-01', '2027-02-10')
    const y = sliceExpiredHistoryYear(one, '2027')
    expect(y.months).toEqual(one.months)
    expect(y.totals).toEqual(one.totals)
    expect(y.priorTotal).toBeNull()
  })

  it('a year with no months falls back to the latest year', () => {
    expect(sliceExpiredHistoryYear(data, '2030').months).toEqual(['2027-01', '2027-02'])
  })

  it('empty data comes back untouched', () => {
    const empty = shapeExpiredHistory([], '2027-03-01', '2027-02-01')
    expect(sliceExpiredHistoryYear(empty, '2027').months).toEqual([])
  })
})
