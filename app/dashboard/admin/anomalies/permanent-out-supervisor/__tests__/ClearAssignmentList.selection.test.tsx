import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// The effective selection is picked ∩ items at render. A repaint after a partial clear removes rows
// the user ticked: the "N selected" count and the pairs "Clear selected" sends must follow the rows
// still on screen, not the stale ticks.
const { clear } = vi.hoisted(() => ({ clear: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ clearPermanentOutAssignments: clear }))
vi.mock('@/components/dashboard/anomalies/AnomalyListPage', () => ({
  AnomalyListPage: ({ items, selectionToolbar, selectedIds }: {
    items: Array<{ id: string }>; selectionToolbar?: React.ReactNode; selectedIds?: Set<string>
  }) => (
    <div>
      {selectionToolbar}
      <div data-testid="selected-ids">{[...(selectedIds ?? [])].join(',')}</div>
      {items.map((i) => <div key={i.id}>{i.id}</div>)}
    </div>
  ),
}))

import ClearAssignmentList from '../ClearAssignmentList'

const item = (id: string) => ({ id, name: id, href: '/x', severity: 'warning' as never })
const props = { title: 't', filename: 'f', page: 1, perPage: 25, canClear: true }

beforeEach(() => { vi.clearAllMocks() })

describe('ClearAssignmentList — selection follows the rows on screen', () => {
  it('a rerender that drops a selected row: the count, the page selection and the action args exclude it', async () => {
    clear.mockResolvedValue({ ok: true, cleared: 2 })
    const { rerender } = render(<ClearAssignmentList {...props} items={[item('e1:d1'), item('e2:d2'), item('e3:d3')]} />)
    fireEvent.click(screen.getByRole('button', { name: /Select all \(3\)/ }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()

    rerender(<ClearAssignmentList {...props} items={[item('e1:d1'), item('e3:d3')]} />)
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(screen.getByTestId('selected-ids').textContent).toBe('e1:d1,e3:d3')

    fireEvent.click(screen.getByRole('button', { name: 'Clear selected' }))
    await waitFor(() => expect(clear).toHaveBeenCalledTimes(1))
    expect(clear).toHaveBeenCalledWith([
      { employeeId: 'e1', detachmentId: 'd1' },
      { employeeId: 'e3', detachmentId: 'd3' },
    ])
  })
})
