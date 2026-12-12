import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// Client and detachment filters are type-to-search over the lists the page already
// passes (detachments run to ~630). Pins that a searched pick reaches the URL.

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

import { HistoryFilters } from '../HistoryFilters'

describe('IDOF HistoryFilters — searchable client/detachment', () => {
  it('a searched client + detachment pick lands in the Apply URL', () => {
    render(
      <HistoryFilters
        clients={[{ id: 'mcd', name: "McDonald's" }, { id: 'ps', name: 'Planet Sports' }]}
        detachments={[{ id: 'd1', name: 'Alpha Makati' }, { id: 'd2', name: 'Bravo Cubao' }]}
        chips={[]} years={[2026]}
        initial={{ flagged: false, missingPaperTrail: false } as never}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Filter by client' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Filter by client' }), { target: { value: 'planet' } })
    fireEvent.click(screen.getByRole('option', { name: 'Planet Sports' }))
    fireEvent.click(screen.getByRole('button', { name: 'Filter by detachment' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Filter by detachment' }), { target: { value: 'cubao' } })
    fireEvent.click(screen.getByRole('option', { name: 'Bravo Cubao' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(push).toHaveBeenCalledWith('/dashboard/admin/clients/idof?client=ps&det=d2')
  })
})
