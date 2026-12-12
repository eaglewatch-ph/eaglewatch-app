import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// The effective selection is picked ∩ items at render. A repaint (a skip, a delete of nothing,
// another admin's change) can remove rows the user ticked: the "N selected" count and the ids the
// reassign dialog receives must follow the rows still on screen, not the stale ticks.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ undoBulkReassignClosedStore: vi.fn(), undoBulkReassignClosedStoreWithoutStore: vi.fn() }))
// The stub dialog shows the ids it was opened with.
vi.mock('../ReassignClosedStoreDialog', () => ({
  default: ({ guardIds }: { guardIds: string[] }) => <div data-testid="dialog-ids">{guardIds.join(',')}</div>,
}))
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

import ClosedStoreReassignList from '../ClosedStoreReassignList'

const item = (id: string) => ({ id, name: id, href: '/x', severity: 'warning' as never })
const ALL = [item('g1'), item('g2'), item('g3')]
const props = { title: 't', filename: 'f', page: 1, perPage: 25, groups: [], canReassign: true }

beforeEach(() => { vi.clearAllMocks() })

describe('ClosedStoreReassignList — selection follows the rows on screen', () => {
  it('a rerender that drops a selected row: the count, the page selection and the dialog ids exclude it', () => {
    const { rerender } = render(<ClosedStoreReassignList {...props} items={ALL} />)
    fireEvent.click(screen.getByRole('button', { name: /Select all \(3\)/ }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()

    rerender(<ClosedStoreReassignList {...props} items={[item('g1'), item('g3')]} />)
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(screen.getByTestId('selected-ids').textContent).toBe('g1,g3')

    fireEvent.click(screen.getByRole('button', { name: 'Reassign to active detachment →' }))
    expect(screen.getByTestId('dialog-ids').textContent).toBe('g1,g3')
  })

  it('a rerender that leaves a single selected row counts exactly one', () => {
    const { rerender } = render(<ClosedStoreReassignList {...props} items={ALL} />)
    fireEvent.click(screen.getByRole('button', { name: /Select all \(3\)/ }))
    rerender(<ClosedStoreReassignList {...props} items={[item('g1')]} />)
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })
})
