// RequestPanel opens on `initialType` (the Guard Guide deep link's ?file=vacation_leave goes through it), and
// still opens on vacation leave when none is given.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import RequestPanel from '../RequestPanel'

vi.mock('@/components/guard-requests/RequestTypeTiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/guard-requests/RequestTypeTiles')>()),
  useConsecDoPolicy: () => true,
}))
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestVacationLeaveForm', () => ({ default: () => <div data-testid="form-vacation_leave" /> }))
vi.mock('@/components/guard-requests/forms/RequestSwapDayOffForm', () => ({ default: () => <div data-testid="form-swap_day_off" /> }))
vi.mock('@/components/guard-requests/forms/RequestConsecutiveDayOffForm', () => ({ default: () => <div data-testid="form-consecutive_day_off" /> }))
vi.mock('@/components/guard-requests/forms/RequestTransferForm', () => ({ default: () => <div data-testid="form-transfer" /> }))

const GUARD = { id: 'g1', full_name: 'Test Guard One', guard_code: 'G-001', guard_position: 'SG', detachment_id: 'd1' }

function renderPanel(initialType?: 'vacation_leave' | 'transfer' | 'swap_day_off') {
  return render(
    <RequestPanel userId="u1"
      guard={GUARD}
      initialType={initialType}
      onClose={() => {}}
      onSubmitted={() => {}}
      toggle={null}
    />,
  )
}

afterEach(() => cleanup())

describe('RequestPanel initialType', () => {
  it('defaults to vacation leave', () => {
    renderPanel()
    expect(screen.getByTestId('form-vacation_leave')).toBeTruthy()
    expect(screen.queryByTestId('form-transfer')).toBeNull()
  })

  it('opens on the day-off swap form (the Guard Guide swap link)', () => {
    renderPanel('swap_day_off')
    expect(screen.getByTestId('form-swap_day_off')).toBeTruthy()
    expect(screen.queryByTestId('form-vacation_leave')).toBeNull()
  })

  it('opens on the requested type', () => {
    renderPanel('transfer')
    expect(screen.getByTestId('form-transfer')).toBeTruthy()
    expect(screen.queryByTestId('form-vacation_leave')).toBeNull()
  })
})
