import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// The effective selection is picked ∩ rows at render. A repaint (a skip, another admin's change)
// can remove rows the user ticked: the "N selected" count, the row checkboxes and the ids the
// reassign dialog receives must follow the rows still on screen, not the stale ticks.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ undoReassignMisfiled: vi.fn(), undoReassignMisfiledWithoutStore: vi.fn() }))
vi.mock('../ReassignMisfiledDialog', () => ({
  default: ({ guardIds }: { guardIds: string[] }) => <div data-testid="dialog-ids">{guardIds.join(',')}</div>,
}))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))
vi.mock('@/lib/use-card-columns', () => ({ useCardColumns: () => [1, vi.fn()], CARD_GRID_CLASS: { 1: '', 2: '', 3: '' } }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

import MisfiledReassignList, { type MisfiledRow } from '../MisfiledReassignList'

const row = (id: string): MisfiledRow => ({
  id, name: `Guard ${id}`, guardCode: id, homeName: 'Home', actualName: 'Actual', recentSoundoffs: 3,
  lastFiled: '2026-09-30', clientRelation: 'same', homeClient: 'C', actualClient: 'C', moveType: 'Same client', href: '/x',
})
const props = { title: 't', filename: 'f', canReassign: true }

beforeEach(() => { vi.clearAllMocks() })

describe('MisfiledReassignList — selection follows the rows on screen', () => {
  it('a rerender that drops a selected row: the count and the dialog ids exclude it', () => {
    const { rerender } = render(<MisfiledReassignList {...props} rows={[row('g1'), row('g2'), row('g3')]} />)
    fireEvent.click(screen.getByRole('button', { name: /Select all \(3\)/ }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()

    rerender(<MisfiledReassignList {...props} rows={[row('g1'), row('g3')]} />)
    expect(screen.getByText('2 selected')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Reassign to actual store →' }))
    const ids = screen.getByTestId('dialog-ids').textContent!.split(',').sort()
    expect(ids).toEqual(['g1', 'g3'])
  })
})
