import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('@/components/admin/profile/ProfileHeaderCard', () => ({ default: () => <div data-testid="header" /> }))
vi.mock('../EmployeeSearchBar', () => ({ default: () => null }))

import EmployeeProfile from '../EmployeeProfile'
import { TooltipProvider } from '@/components/ui/tooltip'

beforeEach(() => {
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

// The off-duty banner (spec 5.7) on the HR profile. `today` is the server PHT day handed down as a prop.
const TODAY = '2026-11-14'
const renderIt = (over: Record<string, unknown>, licenceInReview?: boolean) =>
  render(
    <TooltipProvider><EmployeeProfile
      employee={{ id: 'e1', full_name: 'Test Guard', employee_type: 'guard', status: 'on_duty', guard_code: 'G1', license_expiry_date: '2026-11-01', ...over } as never}
      detachmentName="Det 1" dependents={[]} contacts={[]} employmentHistory={[]}
      lastReport={null as never} today={TODAY} nowMs={Date.UTC(2026, 10, 14)}
      {...(licenceInReview === undefined ? {} : { licenceInReview })}
    /></TooltipProvider>,
  )

describe('EmployeeProfile off-duty banner', () => {
  it('shows for an on_duty guard with an expired licence', () => {
    renderIt({})
    expect(screen.getByText('Expired — should be off duty')).toBeTruthy()
    expect(screen.queryByText(/waiting for HR approval/)).toBeNull()
  })
  it('stays while a renewal is in review, with the waiting note', () => {
    renderIt({}, true)
    expect(screen.getByText('Expired — should be off duty')).toBeTruthy()
    expect(screen.getByText(/renewal in review — waiting for HR approval/)).toBeTruthy()
  })
  it('does not show for a reserve guard or a licence expiring today', () => {
    renderIt({ status: 'reserve' })
    expect(screen.queryByText('Expired — should be off duty')).toBeNull()
    cleanup()
    renderIt({ license_expiry_date: TODAY })
    expect(screen.queryByText('Expired — should be off duty')).toBeNull()
  })
})
