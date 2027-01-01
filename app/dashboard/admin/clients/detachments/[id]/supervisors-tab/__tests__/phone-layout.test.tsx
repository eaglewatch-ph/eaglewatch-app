import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/app/dashboard/admin/clients/detachments/EmployeeCombo', () => ({ EmployeeCombo: () => <div data-testid="combo" /> }))

import SupervisorsTable from '../SupervisorsTable'

afterEach(cleanup)

const hasAll = (el: Element, ...tokens: string[]) => tokens.every((t) => el.className.split(/\s+/).includes(t))

describe('Add Detachment supervisor table on a phone', () => {
  const render1 = () => {
    render(<SupervisorsTable options={[{ id: 'e1', full_name: 'Ana Cruz', employee_type: 'supervisor' }]} today="2026-10-14" />)
  }
  it('wraps its title + actions under each other instead of squeezing the title', () => {
    render1()
    const title = screen.getByRole('heading', { name: 'Supervisors / Security Assistants' })
    const header = title.parentElement!.parentElement!
    expect(hasAll(header, 'flex', 'flex-wrap')).toBe(true)
    expect(hasAll(screen.getByText('+ Add Supervisor').parentElement!, 'flex-wrap')).toBe(true)
  })
  it('pins the Person column (header and cells) while the table scrolls sideways', () => {
    render1()
    const th = screen.getByRole('columnheader', { name: 'Person' })
    expect(hasAll(th, 'sticky', 'left-0', 'bg-gray-50')).toBe(true)
    const td = screen.getByTestId('combo').closest('td')!
    expect(hasAll(td, 'sticky', 'left-0', 'bg-white')).toBe(true)
  })
})
