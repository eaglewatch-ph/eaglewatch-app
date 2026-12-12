// lib/dashboard/health/__tests__/tenure.test.ts
import { describe, it, expect } from 'vitest'
import { buildTenureBands } from '../cards/tenure'

type RawRow = {
  id: string
  status: string
  episode_start: string | null   // open episode start_date
  employee_start: string | null  // employees.start_date fallback
}

describe('buildTenureBands', () => {
  const today = '2026-06-10'

  const rows: RawRow[] = [
    // <6mo: hired 2026-03-01
    { id: '1', status: 'on_duty', episode_start: '2026-03-01', employee_start: '2026-03-01' },
    // 6-24mo: hired 2024-12-10
    { id: '2', status: 'on_duty', episode_start: '2024-12-10', employee_start: '2024-12-10' },
    // 2-5y: hired 2023-01-15, but episode_start NULL → fallback to employee_start
    { id: '3', status: 'borrowed', episode_start: null, employee_start: '2023-01-15' },
    // 5y+: hired 2019-05-20
    { id: '4', status: 'on_vacation_leave', episode_start: '2019-05-20', employee_start: '2019-05-20' },
    // unknown: no dates at all
    { id: '5', status: 'reserve', episode_start: null, employee_start: null },
  ]

  it('produces 5 band entries (one per band including unknown)', () => {
    const bands = buildTenureBands(rows, today)
    expect(bands).toHaveLength(5)
  })
  it('<6mo count = 1', () => {
    const bands = buildTenureBands(rows, today)
    const b = bands.find(b => b.band === '<6mo')
    expect(b?.count).toBe(1)
  })
  it('6-24mo count = 1', () => {
    const bands = buildTenureBands(rows, today)
    const b = bands.find(b => b.band === '6-24mo')
    expect(b?.count).toBe(1)
  })
  it('2-5y count = 1 (fallback to employee_start)', () => {
    const bands = buildTenureBands(rows, today)
    const b = bands.find(b => b.band === '2-5y')
    expect(b?.count).toBe(1)
  })
  it('5y+ count = 1', () => {
    const bands = buildTenureBands(rows, today)
    const b = bands.find(b => b.band === '5y+')
    expect(b?.count).toBe(1)
  })
  it('unknown count = 1 (no dates)', () => {
    const bands = buildTenureBands(rows, today)
    const b = bands.find(b => b.band === 'unknown')
    expect(b?.count).toBe(1)
  })
  it('total = 5', () => {
    const bands = buildTenureBands(rows, today)
    const total = bands.reduce((s, b) => s + b.count, 0)
    expect(total).toBe(5)
  })
})
