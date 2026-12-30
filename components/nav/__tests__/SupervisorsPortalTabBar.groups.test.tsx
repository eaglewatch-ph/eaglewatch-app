/**
 * @vitest-environment jsdom
 */
// Desktop portal navigation. Failure caught: a group whose tabs cannot be reached, or one that leaves the page when pressed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

const nav = { path: '/dashboard/supervisors-portal/roster' }
vi.mock('next/navigation', () => ({
  usePathname: () => nav.path,
  useSearchParams: () => new URLSearchParams('det=d1'),
}))
vi.mock('@/components/nav/PortalBadgeProvider', () => ({
  usePortalBadges: () => ({ unreadNotifications: 0, pendingRequests: 2, expiringDocs: 4, expiredDocs: 3 }),
}))

import SupervisorsPortalBottomBar from '@/components/nav/SupervisorsPortalBottomBar'
import SupervisorsPortalTabBar from '@/components/nav/SupervisorsPortalTabBar'

beforeEach(() => { nav.path = '/dashboard/supervisors-portal/roster' })
afterEach(cleanup)

const row2 = () => {
  const el = document.getElementById('portal-subnav')!
  return el.hidden ? [] : within(el).getAllByRole('link').map((a) => a.textContent)
}
const group = (name: RegExp) => screen.getByRole('button', { name })

describe('portal tab groups', () => {
  it('opens on the current page group, shows another group on press, and falls back after a navigation', () => {
    const view = render(<SupervisorsPortalTabBar />)
    expect(row2()[0]).toBe('Manpower Roster')
    fireEvent.click(group(/^Duty Hours/))
    expect(row2()).toEqual(['Daily Reports (DAR)', 'Manhour Chart (DMC)', 'Manhour Deviation', 'Manhour Audits'])
    expect(group(/^Duty Hours/).getAttribute('aria-expanded')).toBe('true')
    // Guards is closed now, so it carries its tabs' waiting work.
    expect(group(/^Guards/).textContent).toContain('5')
    nav.path = '/dashboard/supervisors-portal/ddo'
    view.rerender(<SupervisorsPortalTabBar />)
    expect(row2()).toContain('Duty Detail Order')
  })

  it('shows no second row on the Dashboard until a group is pressed', () => {
    nav.path = '/dashboard/supervisors-portal'
    render(<SupervisorsPortalTabBar />)
    expect(row2()).toEqual([])
    fireEvent.click(group(/^Site Records/))
    expect(row2()).toEqual(['Inspections', 'Duty Detail Order', 'My Critical Incidents'])
  })

  // Failure caught: the phone's More button and the desktop's closed Guards group showing two different totals.
  it('shows the same total on the closed Guards group and the phone More button, expiring papers left out', () => {
    nav.path = '/dashboard/supervisors-portal'
    render(<><SupervisorsPortalTabBar /><SupervisorsPortalBottomBar /></>)
    const spoken = (button: HTMLElement) => button.querySelector('.sr-only')?.textContent
    const desktop = spoken(group(/^Guards/))
    expect(desktop).toBe('5 pending requests and guards with an expired 201 document')
    expect(spoken(group(/More$/))).toBe(desktop)
  })
})
