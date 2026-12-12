// #1977: the bulk-selection "Apply Movement" control (and its undo toast) follows Deployment edit, not HR edit —
// the same flag (canFileMovement) as the row menu's File Movement. A viewer without it keeps the list.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'

const captured: { config: QueuePageConfig<never> | null } = { config: null }

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/employees/list',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '#' }) }))
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: QueuePageConfig<never> }) => { captured.config = p.config; return null },
}))
vi.mock('../EmployeeExpandedPanel', () => ({ default: () => null }))
vi.mock('../EmployeeSecondaryFilters', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('../../export-actions', () => ({ exportEmployeeRows: vi.fn() }))
vi.mock('../bulk-actions', () => ({
  bulkApplyEmployeeMovement: vi.fn(),
  bulkUndoEmployeeMovement: vi.fn(), bulkUndoEmployeeMovementWithoutStore: vi.fn(),
  recountEmployeeBulkFilter: vi.fn(async () => 2),
}))

import EmployeesListClient from '../EmployeesListClient'

const base = {
  sections: [], perPage: 25, grouped: false, filter: {}, activeFilters: [], sortRaw: null, cohort: 'guards',
  tierCounts: [], totalMatching: 2, grandTotal: 2, detachments: [], statuses: [], exportParams: {}, exportFilename: 'x',
  exportColumns: [], bulkEligibleMatching: 2,
}
// The header toggle is the only thing that sets bulkMode, and the shell refuses row selection and hides the
// action bar unless bulkMode is on — so it must follow the same flag as the bulk actions themselves.
function renderHeaderAction() {
  const action = captured.config?.headerAction
  if (!action) throw new Error('no headerAction')
  cleanup()
  render(<>{action}</>)
}

function renderList(flags: { canEdit: boolean; canFileMovement: boolean }) {
  render(<EmployeesListClient {...({ ...base, ...flags } as unknown as React.ComponentProps<typeof EmployeesListClient>)} />)
}

describe('EmployeesListClient: bulk Apply Movement access (Deployment edit, not HR edit)', () => {
  beforeEach(() => { captured.config = null; cleanup() })

  it('HR editor without Deployment edit: the list renders but there is no bulk action and no undo', () => {
    renderList({ canEdit: true, canFileMovement: false })
    expect(captured.config).not.toBeNull()
    expect(captured.config?.bulkActions).toBeUndefined()
  })

  it('Deployment editor without HR edit: Apply Movement, select-all-matching and undo are present', () => {
    renderList({ canEdit: false, canFileMovement: true })
    const bulk = captured.config?.bulkActions
    expect(bulk?.enabled).toBe(true)
    expect(bulk?.actions.map((a) => a.label)).toEqual(['Apply Movement'])
    expect(bulk?.selectAllMatching).toBeTruthy()
    expect(bulk?.onUndo).toBeTypeOf('function')
  })

  it('neither flag: no bulk action', () => {
    renderList({ canEdit: false, canFileMovement: false })
    expect(captured.config?.bulkActions).toBeUndefined()
  })

  it('header Select toggle: present for Deployment editor without HR edit', () => {
    renderList({ canEdit: false, canFileMovement: true })
    renderHeaderAction()
    expect(screen.getByRole('button', { name: /select/i })).toBeTruthy()
  })

  it('header Select toggle: absent for HR editor without Deployment edit (it would select rows with nothing to do)', () => {
    renderList({ canEdit: true, canFileMovement: false })
    renderHeaderAction()
    expect(screen.queryByRole('button', { name: /select/i })).toBeNull()
  })

  it('header Select toggle: absent with neither flag', () => {
    renderList({ canEdit: false, canFileMovement: false })
    renderHeaderAction()
    expect(screen.queryByRole('button', { name: /select/i })).toBeNull()
  })
})
