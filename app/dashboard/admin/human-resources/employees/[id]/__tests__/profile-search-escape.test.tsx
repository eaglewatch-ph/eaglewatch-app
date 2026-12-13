// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: async () => [] }))

import EmployeeSearchBar from '../EmployeeSearchBar'

// The box is a type="search" input: browsers clear its text on Escape unless the key is handled. Escape must only close
// the results list, so a person who presses Escape keeps what they typed.
describe('employee profile search bar', () => {
  it('Escape is handled (default prevented) so the typed text stays', () => {
    render(<EmployeeSearchBar currentId="e-1" />)
    const box = screen.getByRole('searchbox')
    fireEvent.change(box, { target: { value: 'Guard Alpha' } })
    const notPrevented = fireEvent.keyDown(box, { key: 'Escape' })
    expect(notPrevented).toBe(false)
    expect((box as HTMLInputElement).value).toBe('Guard Alpha')
  })
})
