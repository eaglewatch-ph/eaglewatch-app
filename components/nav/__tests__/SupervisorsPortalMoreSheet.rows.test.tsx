/**
 * @vitest-environment jsdom
 */
// The More sheet's rows (Portal Guide then Supervisor Guide, hidden-path filtering) and its height bound.
// jsdom cannot measure layout, so the height fix is pinned as class presence.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/supervisors-portal',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/nav/PortalBadgeProvider', () => ({
  usePortalBadges: () => ({ unreadNotifications: 0, pendingRequests: 0, expiringDocs: 0, expiredDocs: 0 }),
}))

import SupervisorsPortalMoreSheet from '@/components/nav/SupervisorsPortalMoreSheet'
import { MORE_TABS, guideHiddenPaths } from '@/components/nav/portal-nav-config'

afterEach(cleanup)

const rowLabels = () => screen.getAllByRole('link').map((a) => a.textContent)

describe('More sheet rows', () => {
  it('lists Portal Guide, then Supervisor Guide, linking to the guide', () => {
    render(<SupervisorsPortalMoreSheet open onOpenChange={() => {}} hiddenTabPaths={[]} />)
    const labels = rowLabels()
    const i = labels.indexOf('Portal Guide')
    expect(i).toBeGreaterThan(-1)
    expect(labels[i + 1]).toBe('Supervisor Guide')
    expect(labels).not.toContain('Guide')
    expect(labels).toHaveLength(MORE_TABS.length)
    expect(screen.getByRole('link', { name: 'Supervisor Guide' }).getAttribute('href')).toBe('/dashboard/reports/guard/guide#for-supervisors')
  })

  it('drops the Supervisor Guide row when the layout hides it, keeping Portal Guide', () => {
    render(<SupervisorsPortalMoreSheet open onOpenChange={() => {}} hiddenTabPaths={guideHiddenPaths(false)} />)
    expect(rowLabels()).not.toContain('Supervisor Guide')
    expect(rowLabels()).toContain('Portal Guide')
  })
})

describe('More sheet headings', () => {
  // Failure caught: a heading left over a group whose rows are all hidden.
  it('shows no heading for an empty group', () => {
    const headings = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    const site = MORE_TABS.filter((t) => t.nav === 'site').map((t) => t.basePath)
    render(<SupervisorsPortalMoreSheet open onOpenChange={() => {}} hiddenTabPaths={[]} />)
    expect(headings()).toEqual(['Guards', 'Duty Hours', 'Site Records', 'Help'])
    cleanup()
    render(<SupervisorsPortalMoreSheet open onOpenChange={() => {}} hiddenTabPaths={site} />)
    expect(headings()).toEqual(['Guards', 'Duty Hours', 'Help'])
  })
})

describe('More sheet height', () => {
  it('bounds the sheet to the viewport and scrolls only the list, header and close outside it', () => {
    render(<SupervisorsPortalMoreSheet open onOpenChange={() => {}} hiddenTabPaths={[]} />)
    const content = document.querySelector('[data-slot="sheet-content"]')!
    // dvh where supported, with a vh fallback that only applies where dvh is not (Chromium/WebView
    // 99-107, Firefox 97-100; not iOS < 15.4, which lacks the cascade layers Tailwind 4 needs): the
    // fallback is the unprefixed class, the dvh one sits behind @supports so it can never be dropped
    // into a browser that lacks it.
    const classes = content.className.split(/\s+/)
    expect(classes).toContain('max-h-[85vh]')
    expect(classes).toContain('supports-[height:100dvh]:max-h-[85dvh]')
    expect(classes).not.toContain('max-h-[85dvh]')
    const list = screen.getByTestId('more-sheet-list')
    for (const c of ['min-h-0', 'overflow-y-auto', 'overscroll-contain']) expect(list.className).toContain(c)
    const header = document.querySelector('[data-slot="sheet-header"]')!
    expect(list.contains(header)).toBe(false)
    expect(screen.getByRole('heading', { name: 'More' })).toBeTruthy()
    expect(list.contains(screen.getByRole('heading', { name: 'More' }))).toBe(false)
    const close = screen.getByRole('button', { name: /close/i })
    expect(list.contains(close)).toBe(false)
  })
})
