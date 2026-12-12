import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))

import ProfileHeaderCard from '../ProfileHeaderCard'

afterEach(cleanup)

const base = {
  id: 'e1', fullName: 'Manorek Reyes', guardCode: 'G1', prevCodes: [], status: 'on_duty',
  photoUrl: null, position: 'Security Guard', detachmentId: null, detachmentName: '',
  startDate: null, contactNumber: null, fullAddress: '', lastAction: null,
  disciplineCases12mo: 0, nowMs: Date.UTC(2026, 9, 8),
}
const HREF = '/dashboard/reports/securityassistant/uir/guards/e1/history#ai-coaching'

// MUTATION: ignore the coachingHref prop -> the first test goes red; render it unconditionally -> the null tests go red.
describe('ProfileHeaderCard UIR AI coaching shortcut', () => {
  it('coachingHref set ⇒ a "UIR AI coaching →" link to it, beside Print AO', () => {
    render(<ProfileHeaderCard {...base} currentAoMovementId="m1" coachingHref={HREF} />)
    const link = screen.getByRole('link', { name: /UIR AI coaching →/ })
    expect(link).toHaveAttribute('href', HREF)
    const printAo = screen.getByRole('link', { name: /Print AO/ })
    expect(link.parentElement).toBe(printAo.parentElement)
  })
  it('null or omitted ⇒ no link (Print AO unaffected)', () => {
    render(<ProfileHeaderCard {...base} currentAoMovementId="m1" coachingHref={null} />)
    expect(screen.queryByText(/UIR AI coaching/)).toBeNull()
    expect(screen.getByRole('link', { name: /Print AO/ })).toBeInTheDocument()
    cleanup()
    render(<ProfileHeaderCard {...base} />)
    expect(screen.queryByText(/UIR AI coaching/)).toBeNull()
  })
  it('shows even when the guard has no live Assignment Order', () => {
    render(<ProfileHeaderCard {...base} coachingHref={HREF} />)
    expect(screen.getByRole('link', { name: /UIR AI coaching →/ })).toHaveAttribute('href', HREF)
    expect(screen.queryByText('Print AO')).toBeNull()
  })
})

const CI_HREF = '/dashboard/reports/securityassistant/critical-incident/stats/sa/e1/coaching'
// MUTATION: ignore ciCoachingHref -> the first test goes red; render it unconditionally -> the null test goes red; drop the sr-only subject -> the name assertion goes red.
describe('ProfileHeaderCard CI AI coaching shortcut (SA)', () => {
  it('ciCoachingHref set ⇒ a "CI AI coaching →" link to it with the SA name as its accessible subject', () => {
    render(<ProfileHeaderCard {...base} position="Security Assistant" ciCoachingHref={CI_HREF} />)
    const link = screen.getByRole('link', { name: /CI AI coaching →\s*for Manorek Reyes/ })
    expect(link).toHaveAttribute('href', CI_HREF)
    expect(screen.queryByText(/UIR AI coaching/)).toBeNull()
  })
  it('null or omitted ⇒ no CI link', () => {
    render(<ProfileHeaderCard {...base} ciCoachingHref={null} />)
    expect(screen.queryByText(/CI AI coaching/)).toBeNull()
    cleanup()
    render(<ProfileHeaderCard {...base} />)
    expect(screen.queryByText(/CI AI coaching/)).toBeNull()
  })
})
