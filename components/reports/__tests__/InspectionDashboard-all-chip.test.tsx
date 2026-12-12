// The period chips on the two SP lists carry a "Last 12 months" chip (a concrete pair, never an unbounded read) and accept an emptied END box
// (an open end). An emptied START box is not offered: the server would floor it, so the page never reads every inspection ever filed.
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push }), usePathname: () => '/list' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspections: vi.fn() }))
vi.mock('../InspectionTable', () => ({ default: () => null }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))

import InspectionDashboard from '../InspectionDashboard'

const DEFAULT = { start: '2026-09-22', end: '2026-10-06' }
const BASE = {
  allRecords: [], isElevated: true, stores: [], clients: [], employees: [], saStoreAssignments: [], monthlyScores: {},
  today: '2026-10-06', range: DEFAULT, baselineRange: DEFAULT,
}
const dateInputs = (c: HTMLElement) => Array.from(c.querySelectorAll('input[type="date"]')) as HTMLInputElement[]

beforeEach(() => push.mockClear())

describe('InspectionDashboard — Last 12 months chip and open end', () => {
  // Failure it catches: the old "All" chip navigating with an empty start, which read every inspection ever filed.
  it('shows a Last 12 months chip, no All chip; clicking it navigates with start = today minus 12 months, end = today', async () => {
    render(<InspectionDashboard {...BASE} />)
    expect(screen.queryByRole('button', { name: 'All' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Last 12 months' }))
    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0][0]).toBe('/list?start=2025-10-06&end=2026-10-06')
  })

  it('the Last 12 months chip is highlighted on exactly that window, and the panels name it', () => {
    render(<InspectionDashboard {...BASE} range={{ start: '2025-10-06', end: '2026-10-06' }} />)
    expect(screen.getByRole('button', { name: 'Last 12 months' }).className).toContain('bg-blue-600')
    expect(screen.getByText('Compliance Heatmap (last 12 months)')).toBeTruthy()
  })

  it('an emptied END box commits as an open end and keeps the start; an emptied START box commits nothing', () => {
    const { container } = render(<InspectionDashboard {...BASE} />)
    const [start, end] = dateInputs(container)
    fireEvent.change(start, { target: { value: '' } })
    fireEvent.blur(start)
    expect(push).not.toHaveBeenCalled()
    fireEvent.change(end, { target: { value: '' } })
    fireEvent.keyDown(end, { key: 'Enter' })
    expect(push).toHaveBeenLastCalledWith('/list?start=2026-09-22&end=')
  })
})
