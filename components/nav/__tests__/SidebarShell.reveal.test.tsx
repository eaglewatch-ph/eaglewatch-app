import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

// Owner 2026-10-08: on a phone the drawer opened at the top, so reaching the
// page you're on (often the Security Assistant group, last in the list) took
// a long scroll every time. Opening it now brings the current page's link —
// or its group header, if that group is collapsed — into view.
const PATH = '/dashboard/reports/securityassistant/payroll'
let pathname = PATH
vi.mock('next/navigation', () => ({ usePathname: () => pathname, useRouter: () => ({ prefetch: () => {} }) }))
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({ saveNavOpenGroups: async () => ({ ok: true }) }))

import SidebarShell from '../SidebarShell'
import NavGroup from '../NavGroup'
import NavItem from '../NavItem'
import { MobileNavProvider, MobileNavTrigger } from '../MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'

afterEach(() => { cleanup(); vi.restoreAllMocks(); pathname = PATH })

function setup(favs?: 'active' | 'idle') {
  render(ui(favs))
  return document.querySelector('nav') as HTMLElement
}
function ui(favs?: 'active' | 'idle') {
  return (
    <ShortcutsProvider>
      <MobileNavProvider>
        <MobileNavTrigger />
        <SidebarShell>
          <aside>
            <nav>
              {favs && (
                <div data-favourites="">
                  <a href="/dashboard/notifications?tab=a" data-active={favs === 'active' ? '' : undefined}>Pinned A</a>
                  <a href="/dashboard/notifications?tab=b">Pinned B</a>
                </div>
              )}
              <NavItem href="/dashboard/notifications" label="Inbox" icon={null} />
              <NavGroup label="Security Assistant" paths={[PATH]}>
                <NavItem href="/dashboard/reports/securityassistant/critical-incident" label="Critical Incident" icon={null} />
                <NavItem href={PATH} label="Payroll" icon={null} />
              </NavGroup>
            </nav>
          </aside>
        </SidebarShell>
      </MobileNavProvider>
    </ShortcutsProvider>
  )
}

// jsdom has no layout: the nav shows 0–600; `far` sits well below that.
function layout(nav: HTMLElement, far: Element) {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this === nav) return { top: 0, bottom: 600, height: 600 } as DOMRect
    if (this === far) return { top: 1200, bottom: 1240, height: 40 } as DOMRect
    return { top: 10, bottom: 50, height: 40 } as DOMRect
  })
}
const hamburger = () => screen.getByRole('button', { name: 'Open navigation' })

describe('SidebarShell — opens at the current page', () => {
  it('the current page link carries aria-current; the others do not', () => {
    setup()
    expect(screen.getByRole('link', { name: 'Payroll' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: 'Critical Incident' }).hasAttribute('aria-current')).toBe(false)
  })

  it('opening the drawer scrolls the current link into the middle of the list', () => {
    const nav = setup()
    layout(nav, screen.getByRole('link', { name: 'Payroll' }))
    expect(nav.scrollTop).toBe(0)
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(1200 - (600 - 40) / 2)
  })

  it('with that group collapsed, it scrolls to the group header instead', () => {
    const nav = setup()
    const header = screen.getByRole('button', { name: 'Security Assistant' })
    expect(header.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(header) // collapse
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('link', { name: 'Payroll' })).toBeNull()
    layout(nav, header)
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(1200 - (600 - 40) / 2)
  })

  it('leaves the list where it is when the current link is already on screen', () => {
    const nav = setup()
    nav.scrollTop = 30
    layout(nav, document.createElement('i')) // every real element sits in view
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(30)
  })
})

// Desktop: the static sidebar is never "opened", so it scrolls on landing and
// on every navigation instead.
describe('SidebarShell — wide screen, drawer never opened', () => {
  // Layout by selector, so it is in place before the first render.
  function layoutBySelector(far: string) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('nav')) return { top: 0, bottom: 600, height: 600 } as DOMRect
      if (this.matches(far)) return { top: 1200, bottom: 1240, height: 40 } as DOMRect
      return { top: 10, bottom: 50, height: 40 } as DOMRect
    })
  }

  it('landing on a page low in the list shows its link', () => {
    layoutBySelector('[aria-current="page"]')
    const nav = setup()
    expect(nav.scrollTop).toBe(1200 - (600 - 40) / 2)
  })

  it('navigating (Cmd-K, a link in the page) to a page whose link is off screen shows it', () => {
    pathname = '/dashboard/notifications'
    layoutBySelector('a[href="/dashboard/reports/securityassistant/payroll"]')
    const { rerender } = render(ui())
    const nav = document.querySelector('nav') as HTMLElement
    expect(nav.scrollTop).toBe(0) // Inbox is current and in view
    pathname = PATH
    rerender(ui())
    expect(nav.scrollTop).toBe(1200 - (600 - 40) / 2)
  })
})

// Owner 2026-10-09: with Favourites pinned at the top of the list, the phone
// drawer should open on them, not scroll past them to the group link.
describe('SidebarShell — Favourites block', () => {
  const rect = (top: number) => ({ top, bottom: top + 40, height: 40 }) as DOMRect
  /** by-element layout: the nav shows 0–600, everything else sits at the given tops (default in view). */
  function layoutTops(nav: HTMLElement, tops: Map<Element, number>) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this === nav) return { top: 0, bottom: 600, height: 600 } as DOMRect
      return rect(tops.get(this) ?? 10)
    })
  }

  it('an active favourite is revealed instead of the group link', () => {
    const nav = setup('active')
    const fav = screen.getByRole('link', { name: 'Pinned A' })
    const group = screen.getByRole('link', { name: 'Payroll' })
    layoutTops(nav, new Map([[fav, 1000], [group, 1400]]))
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(1000 - (600 - 40) / 2)
  })

  it('an active favourite wins on a wide screen too (no drawer opening)', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('nav')) return { top: 0, bottom: 600, height: 600 } as DOMRect
      if (this.matches('[data-active]')) return rect(1000)
      if (this.matches('[aria-current="page"]')) return rect(1400)
      return rect(10)
    })
    const nav = setup('active')
    expect(nav.scrollTop).toBe(1000 - (600 - 40) / 2)
  })

  it('opening the drawer with favourites but none active starts at the top, not at the current link', () => {
    const nav = setup('idle')
    nav.scrollTop = 500
    layoutTops(nav, new Map([[screen.getByRole('link', { name: 'Payroll' }), 1400]]))
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(0)
  })

  it('navigating with the drawer closed still reveals the current link, favourites or not', () => {
    pathname = '/dashboard/notifications'
    const { rerender } = render(ui('idle'))
    const nav = document.querySelector('nav') as HTMLElement
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this === nav) return { top: 0, bottom: 600, height: 600 } as DOMRect
      return rect(this.matches('a[href="' + PATH + '"]') ? 1400 : 10)
    })
    pathname = PATH
    rerender(ui('idle'))
    expect(nav.scrollTop).toBe(1400 - (600 - 40) / 2)
  })

  it('without favourites, opening the drawer still reveals the current link', () => {
    const nav = setup()
    layoutTops(nav, new Map([[screen.getByRole('link', { name: 'Payroll' }), 1400]]))
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(1400 - (600 - 40) / 2)
  })

  // R1: clicking a link that is already on screen must never jump the list, even
  // when that page is also pinned as a favourite.
  it('an active favourite does not move a list that already shows the current link', () => {
    const nav = setup('active')
    nav.scrollTop = 500
    // The list is scrolled down: the favourite is above the fold, the clicked link is in view.
    layoutTops(nav, new Map([[screen.getByRole('link', { name: 'Pinned A' }), -300]]))
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(500)
  })

  it('an active favourite is revealed only when the current link is off screen', () => {
    const nav = setup('active')
    nav.scrollTop = 500
    layoutTops(nav, new Map([[screen.getByRole('link', { name: 'Payroll' }), 1400], [screen.getByRole('link', { name: 'Pinned A' }), 1000]]))
    fireEvent.click(hamburger())
    expect(nav.scrollTop).toBe(500 + 1000 - (600 - 40) / 2)
  })

  // R2: the route change that closes the drawer renders once with it still open;
  // that render must not count as an opening.
  it('a route change while the drawer is open reveals the current link, never snaps to the top', () => {
    pathname = PATH
    const { rerender } = render(ui('idle'))
    const nav = document.querySelector('nav') as HTMLElement
    fireEvent.click(hamburger()) // opens: starts at the top
    const writes: number[] = []
    let top = nav.scrollTop
    Object.defineProperty(nav, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { writes.push(v); top = v } })
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this === nav) return { top: 0, bottom: 600, height: 600 } as DOMRect
      return rect(this.matches('a[href="/dashboard/notifications"]') ? 1400 : 10)
    })
    pathname = '/dashboard/notifications'
    rerender(ui('idle'))
    expect(writes).not.toContain(0)
    expect(writes).toContain(1400 - (600 - 40) / 2)
  })
})
