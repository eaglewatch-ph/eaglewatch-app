import { describe, expect, it } from 'vitest'
import { shapeExpiredHistory } from './expired-history'
import { buildExpiredHistoryCsvRows } from './expired-history-csv'

describe('buildExpiredHistoryCsvRows priorTotal', () => {
  const data = shapeExpiredHistory(
    [
      { month: '2027-01', doc_key: 'nbi_clearance', expired_count: 15 },
      { month: '2027-02', doc_key: 'nbi_clearance', expired_count: 14 },
    ],
    '2027-01-01',
    '2027-02-10',
  )
  const change = (prior?: number | null) =>
    buildExpiredHistoryCsvRows(data, { priorTotal: prior }).find((r) => r.document === 'Change')!

  it('writes the first Change cell as a delta against the prior month when given', () => {
    expect(change(12)['2027-01']).toBe(3)
    expect(change(12)['2027-02']).toBe(-1)
  })
  it('leaves the first Change cell empty without a prior', () => {
    expect(change(null)['2027-01']).toBe('')
    expect(change()['2027-01']).toBe('')
  })
})
