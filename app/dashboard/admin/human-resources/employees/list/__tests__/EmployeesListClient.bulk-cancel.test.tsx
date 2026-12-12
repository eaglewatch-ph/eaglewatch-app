// Cancelling the Apply Movement dialog must resolve the shell's promise with { ok: true, cancelled: true }
// so BulkActionBar keeps the selection (an { ok: true, applied: 0 } would clear it).
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'
import type { BulkSelection, BulkResult } from '@/components/admin/queue-page/bulk-selection'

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

const props = {
  sections: [], perPage: 25, grouped: false, canEdit: true, canFileMovement: true, filter: {}, activeFilters: [], sortRaw: null, cohort: 'guards',
  tierCounts: [], totalMatching: 2, grandTotal: 2, detachments: [], statuses: [], exportParams: {}, exportFilename: 'x',
  exportColumns: [], bulkEligibleMatching: 2,
}
const sel: BulkSelection = { mode: 'ids', ids: ['a', 'b'] }

describe('EmployeesListClient: the Apply Movement dialog\'s Cancel keeps the selection', () => {
  beforeEach(() => { captured.config = null })

  it('Cancel resolves { ok: true, cancelled: true }', async () => {
    render(<EmployeesListClient {...(props as unknown as React.ComponentProps<typeof EmployeesListClient>)} />)
    const apply = captured.config?.bulkActions?.actions[0]
    if (!apply) throw new Error('no bulk action')
    let settled: BulkResult | null = null
    await act(async () => { void apply.onBulk(sel).then((r) => { settled = r }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(settled).toEqual({ ok: true, cancelled: true }))
  })
})
