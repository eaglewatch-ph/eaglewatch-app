// The Overdue Stores card and SA Activity's Overdue column are one rule (overdueStoreIds): a store with no row in the filtered rows,
// among the Store select's stores and, with an SA selected, that SA's assignments. Also: SA Activity's totals equal the list even when a
// report has no sa_id ("No SA recorded" row).
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/list' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspections: vi.fn() }))
vi.mock('@/components/PeriodFilterChips', () => ({ default: () => null }))
vi.mock('../InspectionTable', () => ({ default: () => null }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))

import InspectionDashboard, { type FullInspectionRow } from '../InspectionDashboard'

const stores = ['s1', 's2', 's3'].map((id) => ({ id, name: `Store ${id}`, ds_count: 1, ns_count: 0, augment_count: 0, client_id: 'c1' }))

function row(id: string, store_id: string, sa_id: string | null, saName: string | null = 'SA'): FullInspectionRow {
  return {
    id, sa_id, store_id, inspection_ref: null, submitted_at: '2026-10-05T01:00:00Z', inspected_at: '2026-10-04T02:00:00Z', overall_score: 8,
    guard_name: null, travel_time_mins: 10, time_spent_mins: 20, submitted_by: 'u1', stores: { name: `Store ${store_id}` },
    security_assistants: saName === null ? null : { full_name: saName },
  } as unknown as FullInspectionRow
}

const DEFAULT = { start: '2026-09-22', end: '2026-10-06' }
const ana = { id: 'sa1', full_name: 'Ana SA' }
const ben = { id: 'sa2', full_name: 'Ben SA' }
const cy = { id: 'sa3', full_name: 'Cy SA' } // no assignments
const BASE = {
  isElevated: true, stores, clients: [{ id: 'c1', name: 'Client One' }], employees: [ana, ben, cy], monthlyScores: {},
  saStoreAssignments: [{ sa_id: 'sa1', store_id: 's1' }, { sa_id: 'sa1', store_id: 's3' }, { sa_id: 'sa2', store_id: 's2' }],
  today: '2026-10-06', range: DEFAULT, baselineRange: DEFAULT,
}
const card = () => screen.getByText('Overdue Stores').previousElementSibling!.textContent
const total = () => screen.getByText('Total Inspections').previousElementSibling!.textContent
/** The SA Activity table row whose first cell is `name` (the name also appears in the SA select). */
const saRow = (name: string) => screen.getAllByRole('row').find((tr) => tr.querySelector('td')?.textContent?.startsWith(name)) as HTMLElement | undefined
/** Its Overdue cell text ("—" when the SA has no assigned store). */
const rowOverdue = (name: string) => saRow(name)!.querySelectorAll('td')[2].textContent
// The selects are found by their first option, since their displayed value changes once a choice is made.
const selectWith = (firstOption: string) => screen.getByRole('option', { name: firstOption }).parentElement as HTMLSelectElement
const pickSa = (id: string) => fireEvent.change(selectWith('All Security Assistants'), { target: { value: id } })
const pickStore = (name: string) => fireEvent.change(selectWith('All Stores / Detachments'), { target: { value: name } })

describe('Overdue Stores card = SA Activity Overdue column', () => {
  const rows = [row('r1', 's1', 'sa1', 'Ana SA'), row('r2', 's2', 'sa2', 'Ben SA')]

  it('with an SA selected the card equals that SA\'s Overdue column (assigned s1 visited, s3 not -> 1)', () => {
    render(<InspectionDashboard {...BASE} allRecords={rows} />)
    expect(card()).toBe('1') // no selection: s3 only
    pickSa('sa1')
    expect(card()).toBe('1')
    expect(rowOverdue('Ana SA')).toBe('1')
    pickSa('sa2')
    expect(card()).toBe('0')
    expect(rowOverdue('Ben SA')).toBe('0')
  })

  it('an SA with no assignments: the card is 0, the same as that SA\'s row (no overdue figure)', () => {
    render(<InspectionDashboard {...BASE} allRecords={rows} />)
    pickSa('sa3')
    expect(card()).toBe('0')
    expect(rowOverdue('Cy SA')).toBe('—')
  })

  it('Store + SA: only the assigned stores inside the Store select; a store outside it never reaches the SA row', () => {
    render(<InspectionDashboard {...BASE} allRecords={rows} />)
    pickSa('sa1')
    pickStore('Store s3') // assigned, no row
    expect(card()).toBe('1')
    expect(rowOverdue('Ana SA')).toBe('1')
    pickStore('Store s2') // not assigned to sa1: nothing eligible
    expect(card()).toBe('0')
    expect(rowOverdue('Ana SA')).toBe('—')
  })

  it('the search narrows both the same way', () => {
    render(<InspectionDashboard {...BASE} allRecords={rows} />)
    pickSa('sa1')
    fireEvent.change(screen.getByPlaceholderText(/Search store/), { target: { value: 'zzz-no-match' } })
    expect(card()).toBe('2') // both assigned stores have no visible row
    expect(rowOverdue('Ana SA')).toBe('2')
  })

  it('a Store select leaves out the SA\'s assignments to other stores: the Stores popover lists no raw id', () => {
    render(<InspectionDashboard {...BASE} allRecords={rows} />)
    pickStore('Store s1') // Ana is assigned s1 and s3
    const buttons = within(saRow('Ana SA')!).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['1', '0', '1']) // inspections, overdue, assigned
    fireEvent.click(buttons[2])
    expect(screen.getByText('Ana SA — Assigned Stores')).toBeTruthy()
    const modal = screen.getByText('Ana SA — Assigned Stores').closest('div')!.parentElement as HTMLElement
    expect(within(modal).getByText('Store s1')).toBeTruthy()
    expect(within(modal).queryByText('s3')).toBeNull()
    expect(within(modal).getByText('1 store')).toBeTruthy()
  })

  it('an SA from the URL (a duty link: sa_id, no select) counts like a selected SA: the card equals that SA\'s row', () => {
    render(<InspectionDashboard {...BASE} allRecords={[row('r1', 's1', 'sa1', 'Ana SA')]} urlFilters={{ sa_id: 'sa1' }} />)
    expect(rowOverdue('Ana SA')).toBe('1') // assigned s1 (visited) and s3 (not)
    expect(card()).toBe('1') // not 2: s2 is not this SA's store
  })

  it('with a store_id in the URL both speak only for that store', () => {
    render(<InspectionDashboard {...BASE} allRecords={[row('r3', 's3', 'sa1', 'Ana SA')]} scopeStoreId="s3" />)
    expect(card()).toBe('0')
    expect(rowOverdue('Ana SA')).toBe('0') // s1 is not covered by this list, so it is not overdue here
  })
})

describe('SA Activity: "No SA recorded"', () => {
  // The sum of the client groups' Sub Total inspections (the panel's total).
  const panelTotal = () => screen.getAllByText('Sub Total').reduce((n, e) => n + Number(e.closest('tr')!.querySelectorAll('td')[1].textContent), 0)

  it('a report with no sa_id gets its own row, so the panel total equals the list', () => {
    const rows = [row('r1', 's1', 'sa1', 'Ana SA'), row('r2', 's1', null, null), row('r3', 's2', null, null)]
    render(<InspectionDashboard {...BASE} allRecords={rows} />)
    expect(total()).toBe('3')
    const none = saRow('No SA recorded')!
    expect(none).toBeTruthy()
    const cells = none.querySelectorAll('td')
    expect(cells[1].textContent).toBe('2') // count
    expect(cells[2].textContent).toBe('—') // no overdue (no assignments)
    expect(cells[3].textContent).toBe('—') // no assigned stores
    expect(cells[4].textContent).toBe('10 min')
    expect(cells[5].textContent).toBe('20 min')
    // grouped under the client of the stores it inspected; the group's total covers all three reports
    expect(panelTotal()).toBe(3)
    // its inspected list opens like any row
    fireEvent.click(within(none).getByTitle('View the 2 stores inspected'))
    expect(screen.getByText('No SA recorded — Stores Inspected (last 14d)')).toBeTruthy()
  })

  it('no extra row without a null-sa report, and it is never an option of the SA select', () => {
    const { unmount } = render(<InspectionDashboard {...BASE} allRecords={[row('r1', 's1', 'sa1', 'Ana SA')]} />)
    expect(saRow('No SA recorded')).toBeUndefined()
    expect(panelTotal()).toBe(1)
    unmount()
    render(<InspectionDashboard {...BASE} allRecords={[row('r1', 's1', null, null)]} />)
    expect(saRow('No SA recorded')).toBeTruthy()
    const select = screen.getByDisplayValue('All Security Assistants') as HTMLSelectElement
    expect(within(select).queryByText('No SA recorded')).toBeNull()
    expect(within(select).queryByText('Unknown SA')).toBeNull()
  })
})
