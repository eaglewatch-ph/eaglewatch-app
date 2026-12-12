import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

const panel = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../panel-data', () => ({ getEmployeePanelData: (...a: unknown[]) => panel.fn(...a) }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

import EmployeeExpandedPanel from '../EmployeeExpandedPanel'
import { movementActivityLabel, requestActivityLabel } from '../panel-data-helpers'

const data = (type: string) => ({
  pendingMovements: 0, flaggedMovements: 0, pendingRequests: 0,
  recentActivity: [{ id: 'mov-1', type, status: 'approved', date: '2026-09-01T02:00:00Z' }],
})

describe('EmployeeExpandedPanel', () => {
  beforeEach(() => { panel.fn.mockReset() })
  afterEach(cleanup)

  it('a failed load shows Retry, and Retry re-fetches this row', async () => {
    // Before: a grey "Failed to load panel data." with no way to try again short of closing and reopening the row.
    panel.fn.mockResolvedValueOnce(null)
    panel.fn.mockResolvedValueOnce(data('Request Back to Duty'))
    render(<EmployeeExpandedPanel id="e1" guardCode="G1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Request Back to Duty')).toBeTruthy()
    expect(panel.fn).toHaveBeenCalledTimes(2)
    expect(panel.fn).toHaveBeenLastCalledWith('e1')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('a movement key reads as its plain name, an unknown key as readable words (never "undefined")', () => {
    // Before: the raw key `request_back_to_duty` was printed.
    expect(movementActivityLabel('request_back_to_duty')).toBe('Request Back to Duty')
    expect(movementActivityLabel('some_new_key')).toBe('Some new key')
    expect(requestActivityLabel('vacation_leave')).toBe('Vacation Leave')
    expect(requestActivityLabel('constructor')).toBe('Constructor')
  })
})
