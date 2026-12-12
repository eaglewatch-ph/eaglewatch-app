import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => <div data-testid="detachment-picker" /> }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => <div data-testid="employee-picker" /> }))

import ExpiringFilesFilterBar from '../ExpiringFilesFilterBar'

const base = { detachment: '', detachmentLabel: '', guard: '', guardLabel: '' }

describe('ExpiringFilesFilterBar — copy status', () => {
  it('shows no copy control unless the records tab turns it on', () => {
    render(<ExpiringFilesFilterBar filters={{ ...base, copy: 'hard_missing' }} onChange={vi.fn()} />)
    expect(screen.queryByLabelText('Hard / soft copy')).toBeNull()
    expect(screen.queryByText(/Copies:/)).toBeNull()   // a copy value on another tab is not advertised as an active filter
  })
  it('offers the six filter values and writes the choice (empty = clear)', () => {
    const onChange = vi.fn()
    render(<ExpiringFilesFilterBar filters={base} onChange={onChange} showCopyFilter />)
    const sel = screen.getByLabelText('Hard / soft copy') as HTMLSelectElement
    expect([...sel.options].map((o) => o.value)).toEqual(['', 'hard_missing', 'soft_missing', 'both_missing', 'promised', 'promise_overdue', 'with_supervisor'])
    fireEvent.change(sel, { target: { value: 'promise_overdue' } })
    expect(onChange).toHaveBeenLastCalledWith({ copy: 'promise_overdue' })
    fireEvent.change(sel, { target: { value: '' } })
    expect(onChange).toHaveBeenLastCalledWith({ copy: null })
  })
  it('shows a clearable chip for an active copy filter', () => {
    const onChange = vi.fn()
    render(<ExpiringFilesFilterBar filters={{ ...base, copy: 'promised' }} onChange={onChange} showCopyFilter />)
    expect(screen.getByText('Copies: Hard copy due date set')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear copy status filter' }))
    expect(onChange).toHaveBeenCalledWith({ copy: null })
  })
})
