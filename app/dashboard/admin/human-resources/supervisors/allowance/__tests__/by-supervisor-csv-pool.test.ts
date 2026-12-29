import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as unknown[] }))
vi.mock('@/lib/allowance/review', () => ({ getAllowanceReview: async () => ({ rows: h.rows, headcountByDet: new Map(), tiers: [], clients: [], cities: [] }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
import { exportBySupervisorCsv } from '../actions'
import type { ReviewFilters } from '@/lib/allowance/review-filters'

const filters: ReviewFilters = { tab: 'by-supervisor', clientId: null, city: null, position: null, nonzeroOnly: false, asOf: '2026-10-14' }
const base = { client_id: 'c1', client_name: 'Omega Corp', city: 'Pasig', area: 'NCR', full_name: 'Dee Cee', guard_code: 'G-1',
  position: 'Detachment Commander', start_date: null, shift: null, count_override: null, standard_override: null, agency_subsidized: null }
const POOLED = { kind: 'main-pooled', subCount: 2, members: [], pooled: { ds_count: 1, ns_count: 1 }, included: [], included_total: 0, actual_client: null, actual_agency: null }
const rows = [
  { ...base, detachment_id: 'omega', detachment_name: 'Omega Ortigas', handled: 24, standard: '3000', client_subsidized: null, total_actual: 2700, excess_lacking: -300, pool: POOLED },
  { ...base, detachment_id: 's36', detachment_name: '36th Site', handled: null, standard: null, client_subsidized: '2700', total_actual: null, excess_lacking: null,
    pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega Ortigas', own_total_actual: 2700 } },
  { ...base, detachment_id: 's40', detachment_name: '40th Site', handled: 3, standard: '600', client_subsidized: null, total_actual: null, excess_lacking: null,
    pool: { kind: 'sub-own-scope', mainId: 'omega', mainName: 'Omega Ortigas', reason: 'no-main-row' } },
  { ...base, detachment_id: 'solo', detachment_name: 'Solo', handled: 3, standard: '600', client_subsidized: null, total_actual: null, excess_lacking: null },
]

describe('exportBySupervisorCsv Pool column (plan E2)', () => {
  it('adds a Pool column before As Of and labels pooled-main, counted-on-main, sub-own-scope and plain rows', async () => {
    h.rows = rows
    const [header, ...lines] = (await exportBySupervisorCsv(filters)).split('\n')
    expect(header.split(',').slice(-2)).toEqual(['Pool', 'As Of'])
    const poolCell = (name: string) => {
      const line = lines.find((l) => l.startsWith(name + ','))
      expect(line, name).toBeDefined()
      const cells = line!.split(',')
      return cells[cells.length - 2]
    }
    expect(poolCell('Omega Ortigas')).toBe('Pooled with 2 sub-detachments')
    expect(poolCell('36th Site')).toBe('Counted on Omega Ortigas')
    expect(poolCell('40th Site')).toBe('Sub of Omega Ortigas')
    expect(poolCell('Solo')).toBe('')
  })
  it('singular wording for one sub', async () => {
    h.rows = [{ ...rows[0], pool: { ...POOLED, subCount: 1 } }]
    const [, line] = (await exportBySupervisorCsv(filters)).split('\n')
    expect(line).toContain('Pooled with 1 sub-detachment,')
  })
})

describe('exportBySupervisorCsv search', () => {
  // The CSV ignored the search box, so it listed people the screen had filtered out.
  it('keeps only rows matching the name, guard code or detachment', async () => {
    h.rows = [rows[0], { ...rows[3], full_name: 'Someone Else', guard_code: 'G-9' }]
    const names = async (q: string) => (await exportBySupervisorCsv({ ...filters, q })).split('\n').slice(1).map((l) => l.split(',')[0])
    expect(await names('dee')).toEqual(['Omega Ortigas'])
    expect(await names('g-9')).toEqual(['Solo'])
    expect(await names('ortigas')).toEqual(['Omega Ortigas'])
  })
})
