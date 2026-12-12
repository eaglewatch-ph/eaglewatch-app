// app/dashboard/settings/__tests__/SettingsTabs.test.tsx
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const url = vi.hoisted(() => ({ search: 'section=display' }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url.search),
  usePathname: () => '/dashboard/settings',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('../NotificationsSection', () => ({ default: (p: { prefsLoadFailed?: boolean; ownerId?: string; viewingAs?: boolean }) => <div>notifications panel{p.prefsLoadFailed ? ' (prefs load failed)' : ''}<span data-testid="n-props">{p.ownerId}|{String(p.viewingAs)}</span></div> }))
vi.mock('../DisplaySection', () => ({ default: (p: { displayLoadFailed?: boolean; ownerId?: string; viewingAs?: boolean }) => <div>display panel{p.displayLoadFailed ? ' (display load failed)' : ''}<span data-testid="d-props">{p.ownerId}|{String(p.viewingAs)}</span></div> }))
vi.mock('../KeyboardSection', () => ({ default: ({ viewingAs }: { viewingAs?: boolean }) => <div>keyboard panel<span data-testid="k-props">{String(viewingAs)}</span></div> }))
vi.mock('../SettingsFocusRefresh', () => ({ default: () => <div data-testid="focus-refresh" /> }))
vi.mock('../SignOutCard', () => ({ default: ({ userId }: { userId: string }) => <div data-testid="signout-card">sign out for {userId}</div> }))

import SettingsTabs from '../SettingsTabs'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

const props = {
  userId: 'u1',
  notifications: { initialPrefs: {}, initialChannelEmail: true, initialPhoneNumber: null, showOrgRulesLink: false, kinds: [] },
  display: { initialLandingPath: null, initialDensity: 'comfortable', landingOptions: [] },
} as unknown as React.ComponentProps<typeof SettingsTabs>

afterEach(() => { cleanup(); __resetUrlParamsOptimistic(); url.search = 'section=display' })

describe('SettingsTabs', () => {
  it('shows the tab named in ?section=', () => {
    render(<SettingsTabs {...props} />)
    expect(screen.getByText('display panel')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Display' }).getAttribute('aria-selected')).toBe('true')
  })

  it('defaults to Notifications for a bare or unknown section', () => {
    url.search = ''
    render(<SettingsTabs {...props} />)
    expect(screen.getByText('notifications panel')).toBeTruthy()
  })

  it('mounts the page-level focus refresh once, whichever tab is shown', () => {
    for (const section of ['notifications', 'display', 'keyboard']) {
      url.search = `section=${section}`
      const { unmount } = render(<SettingsTabs {...props} />)
      expect(screen.getAllByTestId('focus-refresh')).toHaveLength(1)
      unmount()
    }
  })

  it('passes prefsLoadFailed through to the notifications panel', () => {
    url.search = ''
    render(<SettingsTabs {...props} notifications={{ ...props.notifications, prefsLoadFailed: true }} />)
    expect(screen.getByText('notifications panel (prefs load failed)')).toBeTruthy()
  })

  it('passes displayLoadFailed through to the display panel', () => {
    render(<SettingsTabs {...props} display={{ ...props.display, displayLoadFailed: true }} />)
    expect(screen.getByText('display panel (display load failed)')).toBeTruthy()
  })

  it('a tab click writes ?section= without a navigation', () => {
    const replace = vi.spyOn(window.history, 'replaceState')
    url.search = ''
    render(<SettingsTabs {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Display' }))
    expect(replace).toHaveBeenCalledWith(null, '', '/dashboard/settings?section=display')
    replace.mockRestore()
  })

  it('follows the URL when it changes underneath (menu link, Back/Forward)', () => {
    const { rerender } = render(<SettingsTabs {...props} />)
    url.search = 'section=notifications'
    rerender(<SettingsTabs {...props} />)
    expect(screen.getByText('notifications panel')).toBeTruthy()
  })

  it('?section=keyboard selects the Keyboard tab and its panel', () => {
    url.search = 'section=keyboard'
    render(<SettingsTabs {...props} />)
    expect(screen.getByText('keyboard panel')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Keyboard' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByText('display panel')).toBeNull()
  })

  it('lists Notifications, Display, Keyboard in that order', () => {
    render(<SettingsTabs {...props} />)
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Notifications', 'Display', 'Keyboard'])
  })

  it('a tab click on Keyboard writes ?section=keyboard', () => {
    const replace = vi.spyOn(window.history, 'replaceState')
    url.search = ''
    render(<SettingsTabs {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Keyboard' }))
    expect(replace).toHaveBeenCalledWith(null, '', '/dashboard/settings?section=keyboard')
    replace.mockRestore()
  })

  it.each(['notifications', 'display', 'keyboard', 'bogus'])('the Sign out card is under the tabs on ?section=%s, outside the tabpanel', (section) => {
    url.search = `section=${section}`
    render(<SettingsTabs {...props} />)
    const card = screen.getByTestId('signout-card')
    expect(card.textContent).toBe('sign out for u1')
    expect(screen.getByRole('tabpanel').contains(card)).toBe(false)
  })

  it.each([[true, 'true'], [false, 'false']])('viewingAs=%s and the owner id reach all three sections', (viewingAs, shown) => {
    for (const [section, id, expected] of [['notifications', 'n-props', 'u1|' + shown], ['display', 'd-props', 'u1|' + shown], ['keyboard', 'k-props', shown]] as const) {
      url.search = `section=${section}`
      render(<SettingsTabs {...props} viewingAs={viewingAs} />)
      expect(screen.getByTestId(id).textContent).toBe(expected)
      cleanup()
    }
  })
})
