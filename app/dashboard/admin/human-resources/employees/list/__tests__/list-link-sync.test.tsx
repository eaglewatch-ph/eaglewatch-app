// The list's URL-backed state: the search box's raw echo and the shallow ?row= write of the Details toggle.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useEffect } from 'react'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

const nav = vi.hoisted(() => ({ writeParams: vi.fn(), row: null as string | null, panelMounts: 0 }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/employees/list',
  useSearchParams: () => new URLSearchParams(nav.row ? { row: nav.row } : {}),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.writeParams, hrefWith: () => '#' }) }))
// Counts mounts (not just the final DOM): a desktop copy that mounts first and is swapped out still ran its fetch.
vi.mock('../EmployeeExpandedPanel', () => ({
  default: function ExpandedPanelStub({ id }: { id: string }) { useEffect(() => { nav.panelMounts += 1 }, []); return <p>{`activity panel ${id}`}</p> },
}))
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
// jsdom has no matchMedia: stub the 767px phone query that useIsMobile reads.
const setPhone = (phone: boolean) => {
  window.matchMedia = ((query: string) => ({ matches: phone, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
}
const applied = (call: unknown[]) => { const sp = new URLSearchParams(); (call[0] as (sp: URLSearchParams) => void)(sp); return sp }

describe('EmployeesListClient: URL-backed state', () => {
  beforeEach(() => { cleanup(); nav.writeParams.mockClear(); nav.row = null; nav.panelMounts = 0 })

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

  // ResponsiveTable renders the phone cards AND the desktop table (CSS hides one). An open row must mount the panel in the visible layout only:
  // two mounts run getEmployeePanelData twice and leave aria-controls pointing at the hidden copy's id. ResponsiveTable gets an explicit `view`
  // from the same signal as the panel, so the layout without the panel is not rendered at all (a px query and the CSS `md` rem breakpoint can disagree).
  it.each([
    ['phone', true, 'dl'],
    ['desktop', false, 'tr'],
  ])('an open row mounts the activity panel once, in the %s layout', (_name, phone, within) => {
    setPhone(phone)
    nav.row = 'e1'
    const { container } = renderList()
    expect(screen.getAllByText('activity panel e1')).toHaveLength(1)
    expect(nav.panelMounts).toBe(1)
    expect(container.querySelector(within === 'dl' ? 'table' : 'dl')).toBeNull()
    expect(container.querySelectorAll('#employee-details-e1')).toHaveLength(1)
    expect(container.querySelector(within === 'dl' ? 'dl' : 'tbody')?.textContent).toContain('activity panel e1')
  })

  // The phone card must also carry the ranked-search label and earlier codes; the desktop name cell has them too, so assert the table is absent first.
  it('phone card holds the ranked-search label and prior employment codes', () => {
    setPhone(true)
    nav.row = 'e1'
    const { container } = renderList()
    expect(container.querySelector('table')).toBeNull() // the phone view renders the cards only, so `container` is the card
    const card = container
    expect(card.querySelector('[data-search-region]')).not.toBeNull()
    expect(card.textContent).toContain('Prior employment codes')
  })
})
