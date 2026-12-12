import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import PendingClosedStoreChip, { ACKNOWLEDGEABLE_REVIEW_STATUSES } from '../PendingClosedStoreChip'

// Closed-store checks (3b-1 X3): a PENDING movement that targets a store that has since closed shows a "Closed" chip with the closing
// day; any other status, an open store, or an unknown store shows nothing. Shared by the movement detail page and the AO form.

describe('PendingClosedStoreChip', () => {
  it('pending + terminated store: "Closed" with the closing day', () => {
    render(<PendingClosedStoreChip reviewStatus="pending" store={{ status: 'terminated', end_date: '2026-10-03' }} />)
    expect(screen.getByText('Closed')).toBeTruthy()
    expect(document.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-03')
  })

  it('pending + legacy undated closure: the chip, no date', () => {
    render(<PendingClosedStoreChip reviewStatus="pending" store={{ status: 'terminated', end_date: null }} />)
    expect(screen.getByText('Closed')).toBeTruthy()
    expect(document.querySelector('time')).toBeNull()
  })

  it.each(['operational', 'single_post', null, undefined])('pending + store status %s: nothing', (status) => {
    const { container } = render(<PendingClosedStoreChip reviewStatus="pending" store={{ status, end_date: null }} />)
    expect(container.textContent).toBe('')
  })

  it('the included set is exactly what the state machine can acknowledge', () => {
    expect([...ACKNOWLEDGEABLE_REVIEW_STATUSES].sort()).toEqual(['flagged', 'needs_review', 'pending'])
  })

  it.each(['pending', 'needs_review', 'flagged'])('movement status %s on a closed store: the chip (not yet applied, or still acknowledgeable)', (rs) => {
    render(<PendingClosedStoreChip reviewStatus={rs} store={{ status: 'terminated', end_date: '2026-10-03' }} />)
    expect(screen.getByText('Closed')).toBeTruthy()
  })

  it.each(['acknowledged', 'cancelled', 'withdrawn', 'borrowed', 'deployed', 'approved_back_to_duty', 'back_to_duty', undefined, null])('movement status %s on a closed store: nothing (applied or history)', (rs) => {
    const { container } = render(<PendingClosedStoreChip reviewStatus={rs} store={{ status: 'terminated', end_date: '2026-10-03' }} />)
    expect(container.textContent).toBe('')
  })

  it('no store row (unknown / not visible): nothing', () => {
    const { container } = render(<PendingClosedStoreChip reviewStatus="pending" store={null} />)
    expect(container.textContent).toBe('')
  })
})
