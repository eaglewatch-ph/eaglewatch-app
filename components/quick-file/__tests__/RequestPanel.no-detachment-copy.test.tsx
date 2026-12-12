// A guard with no detachment dead-ends the request form. The unlocked modal can point at its Movement tab; a
// kind-locked modal (toggle null, a viewer without Deployment edit) has no such tab and may not file movements.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('@/components/guard-requests/RequestTypeTiles', () => ({
  RequestFormOverlay: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  useConsecDoPolicy: () => null,
  TILES: [],
}))
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestVacationLeaveForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestSwapDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestConsecutiveDayOffForm', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/RequestTransferForm', () => ({ default: () => null }))

import RequestPanel from '../RequestPanel'

const guard = {
  id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', status: 'on_duty',
  detachment_id: '', position: 'SG',
} as never

const props = { guard, userId: 'u1', onClose: vi.fn(), onSubmitted: vi.fn() }

afterEach(cleanup)

describe('RequestPanel — guard without a detachment', () => {
  it('unlocked modal keeps the "File a movement first" copy', () => {
    render(<RequestPanel {...props} toggle={<div role="tablist">toggle</div>} />)
    expect(screen.getByText(/File a movement first/)).toBeTruthy()
    expect(screen.queryByText(/Deployment access/)).toBeNull()
  })

  it('locked modal (no toggle) points at someone with Deployment access, not at a movement', () => {
    const onChangeGuard = vi.fn()
    render(<RequestPanel {...props} toggle={null} onChangeGuard={onChangeGuard} />)
    expect(screen.queryByText(/File a movement first/)).toBeNull()
    expect(screen.getByText(/Ask someone with Deployment access to assign one/)).toBeTruthy()
    fireEvent.click(screen.getByText(/Pick a different guard/))
    expect(onChangeGuard).toHaveBeenCalledTimes(1)
  })
})
