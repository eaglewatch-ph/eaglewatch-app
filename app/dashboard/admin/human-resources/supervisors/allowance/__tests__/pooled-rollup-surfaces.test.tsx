import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react'
const h = vi.hoisted(() => ({ rows: [] as unknown[], fails: false }))
vi.mock('@/lib/allowance/review', () => ({
  getAllowanceReview: async () => {
    if (h.fails) throw new Error('synthetic read failure')
    return { rows: h.rows, headcountByDet: new Map(), tiers: [], clients: [{ id: 'c1', name: 'Omega Corp' }], cities: ['Makati', 'Pasig'] }
  },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
vi.mock('../FiltersBar', () => ({ default: () => null }))
vi.mock('@/components/admin/AllowanceHistoryChart', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors',
  useSearchParams: () => new URLSearchParams('view=allowance&tab=by-client&asOf=2026-10-14&city=Pasig&position=DC'),
  unstable_rethrow: () => {},
}))
import { exportByClientCsv } from '../actions'
import ByClientTab from '../ByClientTab'
import AllowanceTab from '../AllowanceTab'
import BySupervisorTable from '../BySupervisorTable'
import { getAllowanceReview, type ReviewRow } from '@/lib/allowance/review'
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
    const review = await getAllowanceReview('2026-10-14')
    // The table and the phone cards are both in the DOM: read the table.
    const omegaRow = () => within(screen.getByRole('table')).getByRole('link', { name: 'Omega Corp' }).closest('tr') as HTMLElement
    render(ByClientTab({ filters: filters('pasig'), review, today: '2026-10-14' }))
    const cells = within(omegaRow()).getAllByRole('cell').map((c) => c.textContent ?? '')
    expect(cells[3]).toMatch(/2,700/); expect(cells[4]).toMatch(/₱0/); expect(cells[5]).toMatch(/2,700/)
    cleanup()
    render(ByClientTab({ filters: filters('makati'), review, today: '2026-10-14' }))
    const zero = within(omegaRow()).getAllByRole('cell').map((c) => c.textContent ?? '')
    expect(zero[3]).toMatch(/₱0/); expect(zero[5]).toMatch(/₱0/)
    expect(zero[7]).toBe('₱0') // nobody was graded: "Matches standard" would be untrue
  })
})

describe('the client link of the roll-up', () => {
  // The list it opened was for today and every city and position, so it did not add up to the row that was clicked.
  it('keeps As of, city and position', async () => {
    render(ByClientTab({ filters: { ...filters('pasig'), position: 'Detachment Commander' }, review: await getAllowanceReview('2026-10-14'), today: '2026-10-14' }))
    const link = screen.getAllByRole('link', { name: 'Omega Corp' })[0]
    const params = Object.fromEntries(new URL(link.getAttribute('href')!, 'http://localhost').searchParams)
    expect(params).toEqual({ view: 'allowance', client: 'c1', nonzero: '0', asOf: '2026-10-14', city: 'Pasig', position: 'DC' })
  })
})

describe('the math drawer', () => {
  // The drawer held the row it was opened with, so after an As of change the old amounts sat under the new date.
  it('shows the current row, and stays closed once that row has left the list', () => {
    const row = (total_actual: number) => ({
      ...common, detachment_id: 'd1', detachment_name: 'Post 1', employee_id: 'e1', full_name: 'Guard 1', guard_code: null,
      shift: null, handled: 1, standard: '1000', client_subsidized: null, agency_subsidized: null, total_actual, excess_lacking: null,
    }) as unknown as ReviewRow
    const table = (rows: ReviewRow[]) => (
      <BySupervisorTable rows={rows} headcountByDet={{ d1: { ds_count: 1, ns_count: 1 } }} tiers={[]} page={1} hasRows />
    )
    const view = render(table([row(1100)]))
    fireEvent.click(screen.getAllByRole('button', { name: 'Show math for Guard 1' })[0])
    expect(screen.getByRole('dialog')).toHaveTextContent('1,100')
    view.rerender(table([row(2200)]))
    expect(screen.getByRole('dialog')).toHaveTextContent('2,200')
    view.rerender(table([]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    view.rerender(table([row(1100)]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('the Allowance tab', () => {
  // A failed read took the whole Supervisors page to the error screen.
  it('a failed read shows the alert', async () => {
    h.fails = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await AllowanceTab({ searchParams: { view: 'allowance' } }))
    expect(screen.getByRole('alert')).toHaveTextContent('load the allowance review')
    h.fails = false
    vi.restoreAllMocks()
  })

  // A slice off by one, or a page number that is ignored, hides assignments for good.
  it('page 2 starts at the 51st assignment', async () => {
    const before = h.rows
    h.rows = Array.from({ length: 51 }, (_, i) => ({
      ...common, detachment_id: `d${i}`, detachment_name: `Post ${i + 1}`, employee_id: `e${i}`, full_name: `Guard ${i + 1}`, guard_code: null,
      city: 'Pasig', shift: null, handled: 1, standard: '1000', client_subsidized: null, agency_subsidized: null, total_actual: null,
      excess_lacking: -(1000 - i),
    }))
    render(await AllowanceTab({ searchParams: { view: 'allowance', page: '2' } }))
    const table = within(screen.getByRole('table'))
    expect(table.getByRole('link', { name: 'Guard 51' })).toBeInTheDocument()
    expect(table.getAllByRole('row')).toHaveLength(2) // the headings and that one
    h.rows = before
  })
})
