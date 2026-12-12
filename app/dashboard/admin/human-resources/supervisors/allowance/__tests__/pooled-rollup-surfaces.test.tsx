import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
const h = vi.hoisted(() => ({ rows: [] as unknown[] }))
vi.mock('@/lib/allowance/review', () => ({ getAllowanceReview: async () => ({ rows: h.rows, headcountByDet: new Map(), tiers: [], clients: [{ id: 'c1', name: 'Omega Corp' }], cities: ['Makati', 'Pasig'] }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
vi.mock('../FiltersBar', () => ({ default: () => null }))
import { exportByClientCsv } from '../actions'
import ByClientTab from '../ByClientTab'
import type { ReviewFilters } from '@/lib/allowance/review-filters'

afterEach(cleanup)
const filters = (city: string): ReviewFilters => ({ tab: 'by-client', clientId: null, city, position: null, nonzeroOnly: false, asOf: '2026-10-14' })
const common = { client_id: 'c1', client_name: 'Omega Corp', position: 'Detachment Commander' }
h.rows = [
  { ...common, detachment_id: 'omega', city: 'Pasig', standard: '3000', client_subsidized: null, agency_subsidized: null, total_actual: 2700, excess_lacking: -300, attributed_client: 2700, attributed_agency: null },
  { ...common, detachment_id: 's36', city: 'Makati', standard: null, client_subsidized: '2700', agency_subsidized: null, total_actual: null, excess_lacking: null, attributed_client: null, attributed_agency: null },
]

describe('pooled roll-up through the CSV and the page', () => {
  it('CSV, main-only city: Client 2700, Agency 0, Total 2700', async () => {
    expect((await exportByClientCsv(filters('pasig'))).split('\n')[1]).toMatch(/^Omega Corp,1,1,2700,0,2700,3000,/)
  })
  it('CSV, sub-only city: all zeros', async () => {
    expect((await exportByClientCsv(filters('makati'))).split('\n')[1]).toMatch(/^Omega Corp,1,1,0,0,0,0,/)
  })
  it('page, main-only: the row shows ₱2,700 client and ₱2,700 total; sub-only: ₱0 / ₱0', async () => {
    render(await ByClientTab({ filters: filters('pasig') }))
    const cells = within(screen.getByRole('link', { name: 'Omega Corp' }).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent ?? '')
    expect(cells[3]).toMatch(/2,700/); expect(cells[4]).toMatch(/₱0/); expect(cells[5]).toMatch(/2,700/)
    cleanup()
    render(await ByClientTab({ filters: filters('makati') }))
    const zero = within(screen.getByRole('link', { name: 'Omega Corp' }).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent ?? '')
    expect(zero[3]).toMatch(/₱0/); expect(zero[5]).toMatch(/₱0/)
  })
})
