import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import ClientPicker from '../ClientPicker'

const clients = [
  { id: 'a', name: 'Alveo Land Corp.', client_number: 131 },
  { id: 'o', name: 'Omega Healthcare' },
  { id: 'n', name: 'Nullo Inc.', client_number: null },
]

function open() {
  render(<form><ClientPicker clients={clients} /></form>)
  fireEvent.click(screen.getByRole('button', { name: 'Company' }))
}

afterEach(cleanup)

describe('ClientPicker Client ID label', () => {
  it('shows "<name> (<n>)" when the company has a Client ID, the bare name otherwise', () => {
    open()
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Alveo Land Corp. (131)',
      'Nullo Inc.',
      'Omega Healthcare',
    ])
  })

  it('typing the Client ID finds the company', () => {
    open()
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: '131' } })
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Alveo Land Corp. (131)'])
  })
})
