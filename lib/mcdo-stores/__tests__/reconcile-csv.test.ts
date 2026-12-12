import { describe, it, expect } from 'vitest'
import { buildReconcileCsv, RECONCILE_CSV_HEADER } from '../reconcile-csv'

const cov = (posted: number, onShift: number, last: string | null = null) => ({ posted, postedNames: [], onShift, lastSoundoffDate: last })
// 12:00 PHT
const AS_OF = '2026-11-13T04:00:00Z'
const AT = '"Nov 13, 2026, 12:00 PM"'
const det = (id: string, status: string) => ({ id, name: `Det ${id}`, status, city: 'Pasig', area: 'NCR', latitude: null, longitude: null, store_code: null })

describe('buildReconcileCsv', () => {
  const csv = buildReconcileCsv(
    [{ detachment: det('q', 'operational'), candidates: [], saName: null, coverage: cov(2, 0, '2026-11-10') }],
    [{ detachment: det('l', 'operational'), store: { id: 's', store_code: 'C-1', store_name: 'S', region: null, pc: null, agency: null, closed_at: '2026-10-01T00:00:00Z' }, saName: null, coverage: cov(1, 1) }],
    [{ detachment: det('c', 'terminated'), classification: 'roving', note: 'covers, many', coverage: cov(0, 0) }],
    [{ id: 'u', store_code: 'C-9', store_name: 'Lonely', region: 'NCR', pc: 'PC1', agency: 'Eaglewatch' }],
    AS_OF,
  ).split('\n')

  it('has the header then one line per row across every list', () => {
    expect(csv[0]).toBe(RECONCILE_CSV_HEADER.join(','))
    expect(csv).toHaveLength(5)
  })
  it('writes status and both guard figures, the last sound-off date only when nobody is on shift, and when it was read', () => {
    expect(csv[1]).toBe(`to_reconcile,Det q,Pasig / NCR,Active,,,No store linked,2,0,2026-11-10,${AT}`)
    expect(csv[2]).toContain('linked,Det l,Pasig / NCR,Active,C-1,Closed 2026-10-01,Store closed in ROG chart but detachment still active,1,1,')
    expect(csv[2].endsWith(`,1,1,,${AT}`)).toBe(true)
  })
  it('says "none in 60 days" for an active detachment with no sound-off, quotes commas, and leaves a terminated empty one blank', () => {
    expect(csv[3]).toBe(`intentionally_unlinked,Det c,"covers, many",Terminated,,,Roving / multi-store,0,0,,${AT}`)
    expect(csv[4]).toBe('eaglewatch_store_unlinked,Lonely,NCR / PC1,,C-9,Open,,,,,')
    const q = buildReconcileCsv([{ detachment: det('q', 'operational'), candidates: [], saName: null, coverage: cov(0, 0) }], [], [], [], AS_OF)
    expect(q).toContain('none in 60 days')
  })
  it('writes "unavailable" (never 0) for both guard figures when the guard read failed', () => {
    const u = buildReconcileCsv([{ detachment: det('q', 'operational'), candidates: [], saName: null, coverage: { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null, unavailable: true } }], [], [], [], AS_OF).split('\n')
    expect(u[1]).toBe(`to_reconcile,Det q,Pasig / NCR,Active,,,No store linked,unavailable,unavailable,,${AT}`)
  })
})
