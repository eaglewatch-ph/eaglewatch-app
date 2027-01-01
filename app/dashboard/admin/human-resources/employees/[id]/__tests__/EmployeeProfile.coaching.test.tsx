import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
// The seam under test is EmployeeProfile's forward of `coachingHref`: capture what the header card is given.
vi.mock('@/components/admin/profile/ProfileHeaderCard', () => ({
  default: (p: { coachingHref?: string | null; ciCoachingHref?: string | null }) => <div data-testid="header" data-coaching={p.coachingHref === undefined ? 'undefined' : String(p.coachingHref)} data-ci={p.ciCoachingHref === undefined ? 'undefined' : String(p.ciCoachingHref)} />,
}))
vi.mock('../EmployeeSearchBar', () => ({ default: () => null }))
const turnOn = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/admin/users/actions', () => ({ turnLoginBackOn: turnOn }))

import EmployeeProfile from '../EmployeeProfile'
import { TooltipProvider } from '@/components/ui/tooltip'
import { toast } from '@/__tests__/helpers/sonner-mock'

beforeEach(() => {
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

const HREF = '/dashboard/reports/securityassistant/uir/guards/e1/history#ai-coaching'
const emp = (type: string) => ({ id: 'e1', full_name: 'Manorek Reyes', employee_type: type, status: 'on_duty', guard_code: 'G1' }) as never
const renderIt = (type: string, coachingHref?: string | null) =>
  render(
    <TooltipProvider><EmployeeProfile
      employee={emp(type)} detachmentName="Det 1" dependents={[]} contacts={[]} employmentHistory={[]}
      lastReport={null as never} today="2026-11-03" nowMs={Date.UTC(2026, 10, 3)}
      {...(coachingHref === undefined ? {} : { coachingHref })}
    /></TooltipProvider>,
  )
const given = () => screen.getByTestId('header').getAttribute('data-coaching')

// MUTATION: forward `coachingHref` unconditionally (drop the guard-only check) -> the non-guard test goes red;
//           drop the forward (always null) -> the guard test goes red.
describe('EmployeeProfile forwards the UIR AI coaching href', () => {
  it('a guard gets the href the page computed', () => {
    renderIt('guard', HREF)
    expect(given()).toBe(HREF)
  })
  it.each(['supervisor', 'sa', 'admin'])('a %s never gets it, even if a href is passed', (type) => {
    renderIt(type, HREF)
    expect(given()).toBe('null')
  })
  it('a guard with no href (page said the viewer is not in the audience) gets null', () => {
    renderIt('guard', null)
    expect(given()).toBe('null')
    cleanup()
    renderIt('guard')
    expect(given()).toBe('null')
  })
})

const CI_HREF = '/dashboard/reports/securityassistant/critical-incident/stats/sa/e1/coaching'
const renderCi = (type: string, ciCoachingHref?: string | null) =>
  render(
    <TooltipProvider><EmployeeProfile
      employee={emp(type)} detachmentName="Det 1" dependents={[]} contacts={[]} employmentHistory={[]}
      lastReport={null as never} today="2026-11-03" nowMs={Date.UTC(2026, 10, 3)}
      {...(ciCoachingHref === undefined ? {} : { ciCoachingHref })}
    /></TooltipProvider>,
  )
const givenCi = () => screen.getByTestId('header').getAttribute('data-ci')

// MUTATION: forward `ciCoachingHref` unconditionally (drop the SA-only check) -> the non-SA test goes red;
//           drop the forward (always null) -> the SA test goes red.
describe('EmployeeProfile forwards the CI AI coaching href (SA only)', () => {
  it('an SA gets the href the page computed', () => {
    renderCi('sa', CI_HREF)
    expect(givenCi()).toBe(CI_HREF)
  })
  it.each(['guard', 'supervisor', 'admin'])('a %s never gets it, even if a href is passed', (type) => {
    renderCi(type, CI_HREF)
    expect(givenCi()).toBe('null')
  })
  it('an SA with no href (viewer not in the audience) gets null', () => {
    renderCi('sa', null)
    expect(givenCi()).toBe('null')
    cleanup()
    renderCi('sa')
    expect(givenCi()).toBe('null')
  })
})

// Catches: a returned guard's login still reading "employee offboarded" with no way to turn it on; the button offered to a viewer the
// database would refuse; a confirmation naming the old supervisor roles instead of the ones the login will get.
describe('EmployeeProfile Login Account(s): a login left off', () => {
  const account = (roles: string[]) => ({ id: 'p1', email: 'login1@example.invalid', status: 'inactive', roles, isPrimary: true, anchor: 'linked-accounts' }) as never
  const renderCard = (status: string, props: { canEditHr?: boolean; isSuperAdmin?: boolean }, roles = ['guard', 'supervisor']) =>
    render(
      <TooltipProvider><EmployeeProfile
        employee={{ id: 'e1', full_name: 'Manorek Reyes', employee_type: 'guard', status, guard_code: 'G1' } as never}
        detachmentName="Det 1" dependents={[]} contacts={[]} employmentHistory={[]} lastReport={null as never} today="2026-11-03" nowMs={Date.UTC(2026, 10, 3)}
        linkedAccounts={[account(roles)]} {...props}
      /></TooltipProvider>,
    )
  const button = () => screen.queryByRole('button', { name: 'Turn login back on' })

  it('a departed employee keeps the offboarded text and no button', () => {
    renderCard('resigned', { canEditHr: true, isSuperAdmin: true })
    expect(screen.getByText('Access deactivated (employee offboarded).')).toBeTruthy()
    expect(button()).toBeNull()
  })

  it('a returned employee gets the button, and the confirmation names the roles the login will have', async () => {
    renderCard('on_duty', { canEditHr: true })
    expect(screen.getByText('This login is off. An admin can turn it on again.')).toBeTruthy()
    expect(screen.queryByText('Access deactivated (employee offboarded).')).toBeNull()
    fireEvent.click(button()!)
    const dialog = await screen.findByRole('alertdialog', { name: 'Turn this login back on?' })
    await screen.findByRole('button', { name: 'Turn login on' })
    expect(dialog.ownerDocument.body.textContent).toContain('Roles: Guard.')
  })

  // Catches: a refusal shown only inside the button, which the refresh removes, so the admin's confirmed click ends with no explanation.
  it('a refusal is also a toast, which stays when the refresh removes the button', async () => {
    turnOn.mockResolvedValue({ error: 'This login is no longer linked to this employee. Refresh the page.' })
    renderCard('on_duty', { canEditHr: true })
    fireEvent.click(button()!)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn login on' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This login is no longer linked to this employee. Refresh the page.'))
  })

  it.each([
    ['without the HR edit right', { canEditHr: false }, ['guard']],
    ['on an admin-tier login for a plain admin', { canEditHr: true }, ['admin', 'guard']],
  ])('no button %s', (_name, props, roles) => {
    renderCard('on_duty', props, roles)
    expect(screen.getByText('This login is off. An admin can turn it on again.')).toBeTruthy()
    expect(button()).toBeNull()
  })
})

// Catches: a failed tag read on the profile's Non-Conforming Tags card reading "No non-conforming tags on file", which tells HR the guard is clean.
// MUTATION: drop the `nonConformingTagsFailed` forward into the card -> the alert test goes red.
describe('EmployeeProfile Non-Conforming Tags card', () => {
  const renderTags = (extra: Record<string, unknown>) =>
    render(
      <TooltipProvider><EmployeeProfile
        employee={emp('guard')} detachmentName="Det 1" dependents={[]} contacts={[]} employmentHistory={[]}
        lastReport={null as never} today="2026-11-03" nowMs={Date.UTC(2026, 10, 3)}
        {...extra}
      /></TooltipProvider>,
    )
  it('a failed tag read shows the Retry alert, never "No non-conforming tags on file."', () => {
    renderTags({ nonConformingTagsFailed: true })
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this guard's non-conforming tags")
    expect(screen.queryByText(/No non-conforming tags on file/)).toBeNull()
  })
  it('a guard with no tags still reads "No non-conforming tags on file."', () => {
    renderTags({})
    expect(screen.getByText(/No non-conforming tags on file/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
