// "Active since" is a PHT calendar date: an instant just before midnight UTC is already the
// next day in Manila, and `.slice(0, 10)` of the ISO string showed the UTC day instead.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action', () => ({
  toggleDarEnrollment: vi.fn(), setDarEnrolledAt: vi.fn(), setDarOwnsHoursFrom: vi.fn(),
}))

import { DarEnrollmentSection } from '../DarEnrollmentSection'

afterEach(cleanup)

describe('DarEnrollmentSection Active since', () => {
  it('2026-03-01T23:30:00Z is 2026-03-02 in Manila: shown and prefilled in the date input', () => {
    render(
      <DarEnrollmentSection detachmentId="d" initial enabledAt="2026-03-01T23:30:00Z" ownsHoursFrom={null}
        ownedToday={false} ownsHistory={[]} today="2026-10-08" />,
    )
    expect(screen.getByText('2026-03-02')).toBeInTheDocument()
    fireEvent.click(screen.getByTitle('Edit enrollment date'))
    expect((document.querySelector('input[type="date"]') as HTMLInputElement).value).toBe('2026-03-02')
  })
})

// #2153: the section stays mounted across an enroll (stable key), and the refreshed `enabledAt` arrives as a new prop. `dateValue` was seeded once,
// so the enrolled block showed "Active since —" and the pencil opened an empty input although the server had the date.
describe('DarEnrollmentSection adopts a changed enabledAt', () => {
  const base = { detachmentId: 'd', ownsHoursFrom: null, ownedToday: false, ownsHistory: [] as [], today: '2026-10-08' }

  it('not enrolled -> enrolled: the new date shows (and prefills the editor) after the rerender', () => {
    const { rerender } = render(<DarEnrollmentSection {...base} initial={false} enabledAt={null} />)
    rerender(<DarEnrollmentSection {...base} initial enabledAt="2026-10-07T02:00:00Z" />)
    expect(screen.getByText('2026-10-07')).toBeInTheDocument()
    fireEvent.click(screen.getByTitle('Edit enrollment date'))
    expect((document.querySelector('input[type="date"]') as HTMLInputElement).value).toBe('2026-10-07')
  })

  it('while the date is being edited, a changed enabledAt does not overwrite what the user typed', () => {
    const { rerender } = render(<DarEnrollmentSection {...base} initial enabledAt="2026-10-01T02:00:00Z" />)
    fireEvent.click(screen.getByTitle('Edit enrollment date'))
    const input = () => document.querySelector('input[type="date"]') as HTMLInputElement
    fireEvent.change(input(), { target: { value: '2026-09-15' } })
    rerender(<DarEnrollmentSection {...base} initial enabledAt="2026-10-05T02:00:00Z" />)
    expect(input().value).toBe('2026-09-15')
    // Cancel goes back to the server's latest value, not the stale one.
    fireEvent.click(screen.getByTitle('Cancel'))
    expect(screen.getByText('2026-10-05')).toBeInTheDocument()
  })
})
