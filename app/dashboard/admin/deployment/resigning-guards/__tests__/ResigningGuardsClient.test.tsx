// Resigning Guards list (synthetic guards only).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('@/components/doc201/HardCopyReceiptDialog', () => ({ default: () => null }))

import ResigningGuardsClient from '../ResigningGuardsClient'
import type { ResigningRow } from '@/lib/employees/resigning-guards-pure'

const row = (o: Partial<ResigningRow>): ResigningRow => ({
  employeeId: 'e1', name: 'Ana Test', guardCode: 'G-001', siteId: 's1', siteName: 'Site One', saNames: ['Sam SA'], lastDay: '2026-12-14',
  filedAt: null, daysLeft: 3, status: 'this_week', paper: 'not_with_hr', paperBy: null,
  copyRows: [{ employee_id: 'e1' } as ResigningRow['copyRows'][number]], flag: null, section: 'resigning', ...o,
})
const LEFT = row({ employeeId: 'l1', name: 'Lia Left', guardCode: 'G-002', section: 'left', status: 'overdue', daysLeft: -5, lastDay: '2026-12-06' })

afterEach(cleanup)

describe('ResigningGuardsClient', () => {
  // Catches: picking "With HR" empties the "Left" list, because it can never match someone who is listed only because their original is
  // not with HR - the page then reads as if nobody had left.
  it('the With HR filter does not empty "Left"; the section says what it is not filtered by', () => {
    render(<ResigningGuardsClient rows={[row({}), LEFT]} today="2026-12-11" canEdit />)
    fireEvent.change(screen.getByLabelText('Original letter'), { target: { value: 'with_hr' } })
    expect(screen.getAllByText('Lia Left').length).toBeGreaterThan(0)
    expect(screen.queryByText('Nobody here.')).toBeNull()
    expect(screen.getByText(/Not filtered by: Original letter/)).toBeTruthy()
  })

  // Catches: the Last day filter silently not applying to "Left" (everyone who left stays listed whatever is picked), and a Last day filter
  // that empties "Left" reading as a plain "Nobody here." instead of a no-match with Clear filters.
  it('the Last day filter still applies to "Left"', () => {
    render(<ResigningGuardsClient rows={[row({}), LEFT]} today="2026-12-11" canEdit />)
    fireEvent.change(screen.getByLabelText('Last day'), { target: { value: 'overdue' } })
    expect(screen.getAllByText('Lia Left').length).toBeGreaterThan(0)
    fireEvent.change(screen.getByLabelText('Last day'), { target: { value: 'upcoming' } })
    expect(screen.queryByText('Lia Left')).toBeNull()
    expect(screen.getAllByText(/matches nobody who left/).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: 'Clear filters' }).length).toBeGreaterThan(0)
  })

  // Catches: the phone card losing its one main action (the old page had no phone layout at all).
  it('a phone card carries "Mark original received" as its main action', () => {
    render(<ResigningGuardsClient rows={[row({})]} today="2026-12-11" canEdit />)
    const card = screen.getAllByRole('button', { name: /Details/ })[0].closest('.bg-card') as HTMLElement
    expect(within(card).getByRole('button', { name: 'Mark original received' })).toBeTruthy()
  })
})
