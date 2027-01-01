import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

const nav = vi.hoisted(() => ({ pathname: '/' }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))

import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import McDonaldsTabBar from '../McDonaldsTabBar'
import PlanetSportsTabBar from '../PlanetSportsTabBar'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

afterEach(() => cleanup())

const SA = '/dashboard/reports/securityassistant'

const BARS = [
  {
    name: "McDonald's",
    Bar: McDonaldsTabBar,
    navLabel: "McDonald's sections",
    inspectionHref: INSPECTION_LIST_PATH.mcdo,
    dutyTab: 9,
    cases: [
      { path: `${SA}/mcdonalds/manpower`, label: 'Manpower' },
      { path: `${SA}/mcdonalds/dashboard`, label: 'Dashboard' },
      { path: `${SA}/mcdonalds/territories`, label: 'Territories' },
      { path: `${SA}/mcdonalds/stores`, label: 'ROG Chart' },
      { path: `${SA}/uir/abc`, label: 'UIR' },
      { path: `${SA}/mcdonalds/stores/import`, label: 'ROG Chart' },
      { path: `${SA}/mcdonalds/stores/reconcile`, label: 'ROG Chart' },
      { path: `${SA}/mcdonalds/dtr/dmc`, label: 'DMC' },
      { path: `${SA}/mcdonalds/daily-time-record`, label: 'DTR' },
    ],
    // Inspection detail/new pages belong to Sound-off & Inspection now (#1292).
    noTab: [`${SA}/mcdonalds/inspection/new`, `${SA}/mcdonalds/inspection/abc`],
  },
  {
    name: 'Planet Sports',
    Bar: PlanetSportsTabBar,
    navLabel: 'Planet Sports sections',
    inspectionHref: INSPECTION_LIST_PATH.planet_sports,
    dutyTab: 8,
    cases: [
      { path: `${SA}/planet-sports/manpower`, label: 'Manpower' },
      { path: `${SA}/planet-sports/dashboard`, label: 'Dashboard' },
      { path: `${SA}/planet-sports/territories`, label: 'Territories' },
      { path: `${SA}/planet-sports/uir/abc`, label: 'UIR' },
      { path: `${SA}/planet-sports/uir/approved`, label: 'UIR' },
      { path: `${SA}/planet-sports/dtr/dmc`, label: 'DMC' },
    ],
    noTab: [`${SA}/planet-sports/inspection/abc`, `${SA}/planet-sports/inspection/det/new`, `${SA}/planet-sports/inspection/det/abc`],
  },
]

describe.each(BARS)('$name tab bar', ({ Bar, navLabel, inspectionHref, cases, noTab }) => {
  it('is a labelled nav landmark', () => {
    nav.pathname = cases[0].path
    render(<Bar />)
    expect(screen.getByRole('navigation', { name: navLabel })).toBeTruthy()
  })

  it.each(cases)('marks exactly one tab current on $path ($label)', ({ path: p, label }) => {
    nav.pathname = p
    const { container } = render(<Bar />)
    const current = container.querySelectorAll('[aria-current="page"]')
    expect(current).toHaveLength(1)
    expect(current[0].textContent).toBe(label)
  })

  it('marks no tab current on a sibling route that only shares a tab href prefix', () => {
    nav.pathname = `${cases[0].path}-archive`
    const { container } = render(<Bar />)
    expect(container.querySelectorAll('[aria-current]')).toHaveLength(0)
  })

  it.each(noTab)('marks no tab current on %s (no section tab owns it)', (p) => {
    nav.pathname = p
    const { container } = render(<Bar />)
    expect(container.querySelectorAll('[aria-current]')).toHaveLength(0)
  })

  it('marks no tab current on an unrelated path', () => {
    nav.pathname = '/dashboard/somewhere-else'
    const { container } = render(<Bar />)
    expect(container.querySelectorAll('[aria-current]')).toHaveLength(0)
  })

  it('gives every tab link the full tap target', () => {
    nav.pathname = cases[0].path
    const { container } = render(<Bar />)
    const links = container.querySelectorAll('a')
    expect(links.length).toBeGreaterThan(5)
    for (const a of links) {
      for (const token of TAP_ALWAYS.split(/\s+/)) expect(a.className).toContain(token)
      expect(a.className).toContain('inline-flex')
    }
  })

  // SAs look for inspections in their client's section bar; #1292 moved the lists
  // under Sound-off & Inspection and an SA could no longer find them (2026-10-07).
  it('has an Inspection tab linking to the Sound-off & Inspection list', () => {
    nav.pathname = cases[0].path
    render(<Bar />)
    const tab = screen.getByRole('link', { name: 'Inspection' })
    expect(tab.getAttribute('href')).toBe(inspectionHref)
  })
})

describe('Planet Sports Territories tab', () => {
  it('sits right after Dashboard and explains itself in its title', () => {
    nav.pathname = `${SA}/planet-sports/territories`
    render(<PlanetSportsTabBar />)
    const names = screen.getAllByRole('link').map((a) => a.textContent)
    expect(names.indexOf('Territories')).toBe(names.indexOf('Dashboard') + 1)
    const tab = screen.getByRole('link', { name: 'Territories' })
    expect(tab.getAttribute('href')).toBe(`${SA}/planet-sports/territories`)
    expect(tab.getAttribute('title')).toBe("Who covers which Planet Sports stores, with each SA's territory on a map")
  })
})

describe("McDonald's Territories tab", () => {
  it('sits right after Dashboard and explains itself in its title', () => {
    nav.pathname = `${SA}/mcdonalds/territories`
    render(<McDonaldsTabBar />)
    const links = screen.getAllByRole('link')
    const names = links.map((a) => a.textContent)
    expect(names.indexOf('Territories')).toBe(names.indexOf('Dashboard') + 1)
    const tab = screen.getByRole('link', { name: 'Territories' })
    expect(tab.getAttribute('href')).toBe(`${SA}/mcdonalds/territories`)
    expect(tab.getAttribute('title')).toBe("Who covers which McDonald's stores, with each SA's territory on a map")
  })
})

// On a phone the strip scrolls sideways and a far tab (7th-Day Duty) was off screen on arrival. jsdom lays nothing out, so each link is given a
// place: tab n starts at n * 100 px and is 100 px wide in a 360 px strip, with 200 px of room past the last tab. Like a browser, the strip cannot be
// scrolled past its end.
describe.each(BARS)('$name tab bar on a narrow screen', ({ Bar, cases, dutyTab }) => {
  let widened = 0
  let width = 360
  let resized: () => void = () => {}
  const DUTY = dutyTab

  beforeEach(() => {
    widened = 0
    width = 360
    const places = new WeakMap<Element, number>()
    const index = (el: HTMLElement) => Array.from(el.parentElement?.children ?? []).indexOf(el)
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return index(this) * 100 + widened })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100)
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) { return this.querySelectorAll('a').length * 100 + 200 + widened })
    vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(function (this: Element) { return places.get(this) ?? 0 })
    vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation(function (this: Element, v: number) { places.set(this, Math.max(0, Math.min(v, this.scrollWidth - this.clientWidth))) })
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resized = cb }
      observe() {}
      disconnect() {}
    })
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const dutyPath = cases[0].path.replace(/[^/]+$/, 'seven-day-duty')
  const strip = () => screen.getByRole('navigation').parentElement!
  /** Where the strip must be for tab n to sit in its middle. */
  const centred = (n: number) => n * 100 - 130
  /** Turning the phone: the strip changes width, and the browser pulls a position now past the end back to it (with a fraction of a pixel). */
  const turn = async (to: number) => {
    width = to
    const end = strip().scrollWidth - to
    if (strip().scrollLeft > end) strip().scrollLeft = end - 0.5
    await act(async () => resized())
  }

  it('centres the current tab on arrival and when the page changes', () => {
    nav.pathname = dutyPath
    const view = render(<Bar />)
    expect(strip().scrollLeft).toBe(centred(DUTY))
    nav.pathname = cases[0].path
    view.rerender(<Bar />)
    expect(strip().scrollLeft).toBe(centred(2))
  })

  it('keeps it centred when a count badge widens the strip after the first paint', async () => {
    nav.pathname = dutyPath
    render(<Bar />)
    widened = 30
    await act(async () => resized())
    expect(strip().scrollLeft).toBe(centred(DUTY) + 30)
  })

  it('leaves a strip the person has scrolled where it is', async () => {
    nav.pathname = dutyPath
    render(<Bar />)
    strip().scrollLeft = 0
    await act(async () => resized())
    expect(strip().scrollLeft).toBe(0)
  })

  it('centres the tab again after the phone is turned wide and back', async () => {
    nav.pathname = dutyPath
    render(<Bar />)
    await turn(840)
    await turn(360)
    expect(strip().scrollLeft).toBe(centred(DUTY))
  })

  it('keeps a scroll the person made while the phone was wide', async () => {
    nav.pathname = dutyPath
    render(<Bar />)
    await turn(840)
    strip().scrollLeft = 100
    await turn(360)
    expect(strip().scrollLeft).toBe(100)
  })
})
