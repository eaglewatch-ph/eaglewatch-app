import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { HardCopyPromiseFields } from '../HardCopyPromiseFields'
import type { HardCopyChoice } from '@/lib/doc201/promise-dates'

// The HR audience of the renewal-submit hard-copy choice (profile "File renewal"): none / guard will pass / original collected by <supervisor>.
const SUPS = [{ userId: 'sup-1', label: 'Sup A (supervisor)' }, { userId: 'sup-2', label: 'Sup B (covering)' }]

describe('HardCopyPromiseFields audience="hr"', () => {
  it('offers the three options', () => {
    render(<HardCopyPromiseFields audience="hr" today="2026-11-09" value={{ kind: 'none' }} onChange={vi.fn()} supervisors={SUPS} />)
    expect(screen.getAllByRole('radio').map((r) => r.parentElement?.textContent)).toEqual([
      'No hard copy to follow', 'Guard will pass the original by', 'Original collected by a supervisor, who hands it to HR by',
    ])
  })
  it('choosing "collected" defaults the date to today + 7 and shows the supervisor picker; picking one fills supervisorUserId', () => {
    const onChange = vi.fn()
    const { rerender } = render(<HardCopyPromiseFields audience="hr" today="2026-11-09" value={{ kind: 'none' }} onChange={onChange} supervisors={SUPS} />)
    fireEvent.click(screen.getAllByRole('radio')[2])
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'collected', promisedBy: '2026-11-16' })
    const v: HardCopyChoice = { kind: 'collected', promisedBy: '2026-11-16' }
    rerender(<HardCopyPromiseFields audience="hr" today="2026-11-09" value={v} onChange={onChange} supervisors={SUPS} />)
    fireEvent.change(screen.getByLabelText('Collected by'), { target: { value: 'sup-2' } })
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'collected', promisedBy: '2026-11-16', supervisorUserId: 'sup-2' })
  })
  it('with no assigned / covering supervisor it says so; the supervisor and guard audiences never show the picker', () => {
    const { unmount } = render(<HardCopyPromiseFields audience="hr" today="2026-11-09" value={{ kind: 'collected', promisedBy: '2026-11-16' }} onChange={vi.fn()} supervisors={[]} />)
    expect(screen.getByText(/No supervisor is assigned to or covering/)).toBeTruthy()
    unmount()
    render(<HardCopyPromiseFields audience="supervisor" today="2026-11-09" value={{ kind: 'collected', promisedBy: '2026-11-16' }} onChange={vi.fn()} />)
    expect(screen.queryByLabelText('Collected by')).toBeNull()
  })
})
