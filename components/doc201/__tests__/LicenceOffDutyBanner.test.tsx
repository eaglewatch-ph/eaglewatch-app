import React from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import LicenceOffDutyBanner from '../LicenceOffDutyBanner'

// The profile banner (spec 5.7): an on-duty guard whose licence lapsed. Today is a prop (server PHT day), never the clock.
const TODAY = '2026-11-14'
afterEach(cleanup)

describe('LicenceOffDutyBanner', () => {
  it('shows for an on_duty guard with an expired licence', () => {
    render(<LicenceOffDutyBanner status="on_duty" licenceExpiryDate="2026-11-13" today={TODAY} renewalInReview={false} />)
    expect(screen.getByRole('status').textContent).toContain('Expired — should be off duty')
    expect(screen.queryByText(/waiting for HR approval/)).toBeNull()
  })

  it('shows for a borrowed guard too', () => {
    render(<LicenceOffDutyBanner status="borrowed" licenceExpiryDate="2025-01-01" today={TODAY} renewalInReview={false} />)
    expect(screen.getByRole('status')).toBeTruthy()
  })

  it('stays on while a renewal is in review and adds the waiting-for-HR note', () => {
    render(<LicenceOffDutyBanner status="on_duty" licenceExpiryDate="2026-11-01" today={TODAY} renewalInReview />)
    expect(screen.getByRole('status').textContent).toContain('Expired — should be off duty')
    expect(screen.getByText(/renewal in review — waiting for HR approval/)).toBeTruthy()
  })

  it('does not show for a reserve guard', () => {
    const { container } = render(<LicenceOffDutyBanner status="reserve" licenceExpiryDate="2026-11-01" today={TODAY} renewalInReview={false} />)
    expect(container.innerHTML).toBe('')
  })

  it('does not show for a licence that expires today, or has no date', () => {
    const a = render(<LicenceOffDutyBanner status="on_duty" licenceExpiryDate={TODAY} today={TODAY} renewalInReview={false} />)
    expect(a.container.innerHTML).toBe('')
    const b = render(<LicenceOffDutyBanner status="on_duty" licenceExpiryDate={null} today={TODAY} renewalInReview={false} />)
    expect(b.container.innerHTML).toBe('')
  })
})
