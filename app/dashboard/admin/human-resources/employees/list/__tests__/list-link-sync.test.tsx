// The list's URL-backed state: the search box's raw echo and the shallow ?row= write of the Details toggle.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

const nav = vi.hoisted(() => ({ writeParams: vi.fn(), row: null as string | null }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/employees/list',
  useSearchParams: () => new URLSearchParams(nav.row ? { row: nav.row } : {}),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.writeParams, hrefWith: () => '#' }) }))
vi.mock('../EmployeeExpandedPanel', () => ({ default: ({ id }: { id: string }) => <p>{`activity panel ${id}`}</p> }))
vi.mock('../EmployeeSecondaryFilters', () => ({ default: () => null }))
vi.mock('../EmployeeRowActions', () => ({ EmployeeMainAction: () => null, EmployeeMenu: () => null }))
vi.mock('../bulk-actions', () => ({
  bulkApplyEmployeeMovement: vi.fn(),
  bulkUndoEmployeeMovement: vi.fn(), bulkUndoEmployeeMovementWithoutStore: vi.fn(),
  recountEmployeeBulkFilter: vi.fn(async () => 1),
}))

import EmployeesListClient from '../EmployeesListClient'

const row = { id: 'e1', full_name: 'Guard One', guard_code: 'G-001', previous_guard_codes: ['G-OLD'], employee_type: 'guard', status: 'active', is_non_confirming: false, searchExactLabel: true }
const props = {
  sections: [{ sectionId: 'all', rows: [row], totalRows: 1, page: 1 }], perPage: 25, grouped: false, canEdit: false, canFileMovement: false, filter: {},
  activeFilters: [], sortRaw: null, cohort: 'guards', tierCounts: [], grandTotal: 1, detachments: [], statuses: [], bulkEligibleMatching: 1, countsFailed: false,
}
const renderList = () => render(<EmployeesListClient {...(props as unknown as React.ComponentProps<typeof EmployeesListClient>)} />)
const applied = (call: unknown[]) => { const sp = new URLSearchParams(); (call[0] as (sp: URLSearchParams) => void)(sp); return sp }

describe('EmployeesListClient: URL-backed state', () => {
  beforeEach(() => { cleanup(); nav.writeParams.mockClear(); nav.row = null })

  // useUrlDraft records the raw draft as committed; a trimmed URL echo reads as an external change and overwrites the words typed after it.
  it('search writes the raw text, trailing space kept, so the echo matches the draft', async () => {
    renderList()
    fireEvent.change(screen.getByPlaceholderText('Search name or guard code…'), { target: { value: 'zzalpha ' } })
    await waitFor(() => expect(nav.writeParams).toHaveBeenCalled())
    expect(applied(nav.writeParams.mock.calls[0]).get('q')).toBe('zzalpha ')
  })

  it('a blank search clears q', async () => {
    renderList()
    fireEvent.change(screen.getByPlaceholderText('Search name or guard code…'), { target: { value: '   ' } })
    await waitFor(() => expect(nav.writeParams).toHaveBeenCalled())
    expect(applied(nav.writeParams.mock.calls[0]).has('q')).toBe(false)
  })

  // Without the write, a copied URL omits the opened row and a closed deep-linked row reopens on reload.
  it('Details toggle writes ?row= shallow when opening and removes it when closing', () => {
    renderList()
    const toggle = () => screen.getByRole('button', { name: 'Show details for Guard One' })
    fireEvent.click(toggle())
    expect(nav.writeParams.mock.calls[0][1]).toEqual({ shallow: true })
    expect(applied(nav.writeParams.mock.calls[0]).get('row')).toBe('e1')
    fireEvent.click(screen.getByRole('button', { name: 'Hide details for Guard One' }))
    const sp = new URLSearchParams({ row: 'e1' }); (nav.writeParams.mock.calls[1][0] as (sp: URLSearchParams) => void)(sp)
    expect(sp.has('row')).toBe(false)
  })

  // ResponsiveTable shows expandedRow only in the desktop table; the phone card's Details must carry the panel itself.
  it('phone card Details holds the activity panel and the ranked-search label once the row is open', () => {
    nav.row = 'e1'
    const { container } = renderList()
    const dl = container.querySelector('dl')
    expect(dl?.textContent).toContain('activity panel e1')
    expect(container.querySelector('[data-search-region]')).not.toBeNull()
  })
})
