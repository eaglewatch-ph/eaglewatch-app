// lib/doc201/strip.test.ts
import { describe, it, expect } from 'vitest'
import { buildExpiringStrip, STRIP_WINDOWS } from './strip'

const TODAY = '2026-07-24'

describe('buildExpiringStrip', () => {
  it('buckets docs into cumulative 7/14/30 windows, due-today inclusive, expired excluded', () => {
    const strip = buildExpiringStrip(
      [
        { docKey: 'drug_test', expiryDate: '2026-07-24' },      // 0d → all windows
        { docKey: 'drug_test', expiryDate: '2026-07-31' },      // 7d → all windows
        { docKey: 'nbi_clearance', expiryDate: '2026-08-01' },  // 8d → 14 + 30
        { docKey: 'lesc', expiryDate: '2026-08-23' },           // 30d → 30 only
        { docKey: 'drug_test', expiryDate: '2026-07-23' },      // expired → excluded
        { docKey: 'drug_test', expiryDate: '2026-08-24' },      // 31d → excluded
      ],
      TODAY,
    )
    expect(strip[7]).toEqual({ total: 2, byType: { drug_test: 2 } })
    expect(strip[14]).toEqual({ total: 3, byType: { drug_test: 2, nbi_clearance: 1 } })
    expect(strip[30]).toEqual({ total: 4, byType: { drug_test: 2, nbi_clearance: 1, lesc: 1 } })
  })

  it('windows are exactly 7, 14, 30', () => {
    expect(STRIP_WINDOWS).toEqual([7, 14, 30])
  })
})
