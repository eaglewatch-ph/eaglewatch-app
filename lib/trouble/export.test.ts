import { describe, it, expect } from 'vitest'
import { troubleCsvRows } from './export'
import type { TroubleSite } from './types'

const site = (id: string, by: Partial<Record<string, number>>): TroubleSite => ({
  detachmentId: id, name: `Site ${id}`, lat: 1, lng: 2,
  byCategory: { critical: 0, biometric: 0, discipline: 0, awol_unverified: 0, awol: 0, awol_notice_sent: 0, ...by } as never,
  total: 0, rawTotal: 0, dominant: 'critical',
})

describe('troubleCsvRows', () => {
  it('emits a header then one row per site with per-category counts', () => {
    const rows = troubleCsvRows([site('1', { critical: 2, awol: 1 })])
    expect(rows[0]).toEqual([
      'Site', 'Critical Incident', 'Biometrics Violation', 'Discipline Case',
      'AWOL Unverified', 'AWOL', 'AWOL Notice Sent', 'Total',
    ])
    expect(rows[1]).toEqual(['Site 1', '2', '0', '0', '0', '1', '0', '3'])
  })
})
