import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The temp-out write actions are admin-only (requireAdminSectionEdit), so a non-admin viewer (an SA on the
// manpower pages) gets a read-only list: no Add, no Edit column. Sentry EWIAPP-3J was an SA clicking a control
// the action then refused.
vi.mock('../temp-out-actions', () => ({
  addTempOut: vi.fn(),
  updateTempOut: vi.fn(),
  deleteTempOut: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

import TempOutSection from '../TempOutSection'

const rows = [
  { id: 'to-1', detachment_id: 'd1', guard_name: 'Alice Cruz', guard_phone: '0917', reason: 'VL', branch_name: 'Branch One' },
]
const stores = [{ id: 'd1', name: 'Branch One', sa_name_raw: 'SA One' }]

afterEach(cleanup)

describe('TempOutSection readOnly', () => {
  it('shows Add and Edit controls by default (admin viewer)', () => {
    render(<TempOutSection rows={rows} stores={stores} />)
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '+ Add Temporary Out Guard' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Action' })).toBeInTheDocument()
  })

  it('hides Add, Edit and the Action column for a read-only (non-admin) viewer but still lists the rows', () => {
    render(<TempOutSection rows={rows} stores={stores} readOnly />)
    expect(screen.getByText('Alice Cruz')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Add Temporary Out Guard/ })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Action' })).toBeNull()
  })

  it('keeps the empty-state row spanning the visible columns when read-only', () => {
    render(<TempOutSection rows={[]} stores={stores} readOnly />)
    expect(screen.getByText('No temporary out guards.').closest('td')).toHaveAttribute('colspan', '7')
  })
})
