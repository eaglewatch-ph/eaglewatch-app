// #1977: the bulk-selection "Apply Movement" control (and its undo toast) follows Deployment edit, not HR edit —
// the same flag (canFileMovement) as the row menu's File Movement. A viewer without it keeps the list.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The real list renders; only the bulk bar is replaced by a capture of the props the list hands it.
type BarProps = React.ComponentProps<typeof import('@/components/admin/list/bulk').BulkBar>
const captured: { bar: BarProps | null } = { bar: null }

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/employees/list',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '#' }) }))
vi.mock('@/components/admin/list/bulk', async (orig) => ({
  ...(await orig<typeof import('@/components/admin/list/bulk')>()),
  BulkBar: (p: BarProps) => { captured.bar = p; return null },
}))
vi.mock('../EmployeeExpandedPanel', () => ({ default: () => null }))
vi.mock('../EmployeeSecondaryFilters', () => ({ default: () => null }))
vi.mock('../bulk-actions', () => ({
  bulkApplyEmployeeMovement: vi.fn(),
  bulkUndoEmployeeMovement: vi.fn(), bulkUndoEmployeeMovementWithoutStore: vi.fn(),
  recountEmployeeBulkFilter: vi.fn(async () => 2),
}))

import EmployeesListClient from '../EmployeesListClient'

const base = {
  sections: [], perPage: 25, grouped: false, filter: {}, activeFilters: [], sortRaw: null, cohort: 'guards',
  tierCounts: [], grandTotal: 2, detachments: [], statuses: [], bulkEligibleMatching: 2, countsFailed: false,
}

function renderList(flags: { canEdit: boolean; canFileMovement: boolean }) {
  render(<EmployeesListClient {...({ ...base, ...flags } as unknown as React.ComponentProps<typeof EmployeesListClient>)} />)
}

describe('EmployeesListClient: bulk Apply Movement access (Deployment edit, not HR edit)', () => {
  beforeEach(() => { captured.bar = null; cleanup() })

  it('HR editor without Deployment edit: the list renders but there is no bulk bar and no undo', () => {
    renderList({ canEdit: true, canFileMovement: false })
    expect(screen.getByRole('group', { name: 'Workforce' })).toBeTruthy()
    expect(captured.bar).toBeNull()
  })

  it('Deployment editor without HR edit: Apply Movement, select-all-matching and undo are present', () => {
    renderList({ canEdit: false, canFileMovement: true })
    expect(captured.bar?.actions.map((a) => a.label)).toEqual(['Apply Movement'])
    expect(captured.bar?.selectAllMatching).toBeTruthy()
    expect(captured.bar?.onUndo).toBeTypeOf('function')
  })

  it('neither flag: no bulk bar', () => {
    renderList({ canEdit: false, canFileMovement: false })
    expect(captured.bar).toBeNull()
  })

  // The Select toggle is the only thing that sets bulkMode, and the bar shows nothing unless bulkMode is on, so it follows the same flag as the bulk actions.
  it('Select toggle: present for Deployment editor without HR edit', () => {
    renderList({ canEdit: false, canFileMovement: true })
    expect(screen.getByRole('button', { name: /select/i })).toBeTruthy()
  })

  it('Select toggle: absent for HR editor without Deployment edit (it would select rows with nothing to do)', () => {
    renderList({ canEdit: true, canFileMovement: false })
    expect(screen.queryByRole('button', { name: /select/i })).toBeNull()
  })

  it('Select toggle: absent with neither flag', () => {
    renderList({ canEdit: false, canFileMovement: false })
    expect(screen.queryByRole('button', { name: /select/i })).toBeNull()
  })

  it('office staff: no Select toggle and no bulk bar even for a Deployment editor (bulk movements are guard operations)', () => {
    render(<EmployeesListClient {...({ ...base, canEdit: true, canFileMovement: true, cohort: 'office' } as unknown as React.ComponentProps<typeof EmployeesListClient>)} />)
    expect(screen.queryByRole('button', { name: /select/i })).toBeNull()
    expect(captured.bar).toBeNull()
  })
})
