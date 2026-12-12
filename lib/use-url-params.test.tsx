import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useUrlParams, shouldUpgradeShallow, __resetUrlParamsOptimistic } from './use-url-params'

// The URL as the app currently sees it. Kept deliberately separate from what
// the router was ASKED to navigate to: the gap between the two is the bug this
// hook exists for — useSearchParams does not move until the RSC payload lands.
let url = ''
const navigations: string[] = []
/** The subset of `navigations` that went through router.push (not replace). */
const pushes: string[] = []

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url),
  usePathname: () => '/list',
  useRouter: () => ({
    replace: (href: string) => { navigations.push(href) },
    push: (href: string) => { navigations.push(href); pushes.push(href) },
  }),
}))

/** Both filter controls on a page — separate components, separate hook calls. */
function renderTwoControls() {
  const a = renderHook(() => useUrlParams())
  const b = renderHook(() => useUrlParams())
  return { a, b }
}

/** Move the browser location, bypassing any replaceState spy a test installed. */
function setLocation(next: string) {
  History.prototype.replaceState.call(window.history, null, '', next ? `/list?${next}` : '/list')
}

/**
 * Same, for the live-address-bar twins: the browser location is authoritative when its pathname matches, so it
 * must move together with what the hook sees (a real landing updates both).
 */
async function liveLandsOn(next: string, hooks: { rerender: () => void }[]) {
  setLocation(next)
  await urlLandsOn(next, hooks)
}

/** Seed the starting query the way the browser holds it: hook value and location together. */
function seedLive(next: string) {
  url = next
  setLocation(next)
}

/** The RSC payload landed: the URL catches up and every hook re-renders. */
async function urlLandsOn(next: string, hooks: { rerender: () => void }[]) {
  url = next
  await act(async () => { for (const h of hooks) h.rerender() })
}

describe('useUrlParams', () => {
  beforeEach(() => {
    url = ''
    window.history.replaceState(null, '', '/')
    navigations.length = 0
    pushes.length = 0
    __resetUrlParamsOptimistic()
  })

  it('builds a second change on top of one still in flight', async () => {
    const { a, b } = renderTwoControls()

    // Control A commits a search. The URL has NOT moved yet.
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'celadoner')) })
    expect(navigations).toEqual(['/list?q=celadoner'])
    expect(url).toBe('')

    // Control B — a different component — fires inside that window.
    await act(async () => { b.result.current.writeParams((sp) => sp.set('preset', 'understaffed')) })

    expect(navigations[1]).toBe('/list?q=celadoner&preset=understaffed')
  })

  it('drops the optimistic copy once the URL catches up', async () => {
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x')) })
    await urlLandsOn('q=x', [a])

    await act(async () => { a.result.current.writeParams((sp) => sp.set('sort', 'name:asc')) })
    expect(navigations[1]).toBe('/list?q=x&sort=name%3Aasc')
  })

  it('keeps the latest copy when an intermediate navigation lands first', async () => {
    const { a, b } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x')) })
    await act(async () => { b.result.current.writeParams((sp) => sp.set('preset', 'p')) })

    // The first navigation resolves while the second is still in flight.
    await urlLandsOn('q=x', [a, b])

    await act(async () => { a.result.current.writeParams((sp) => sp.set('sort', 'name:asc')) })
    expect(navigations[2]).toBe('/list?q=x&preset=p&sort=name%3Aasc')
  })

  it('yields to a change it did not make (back button, saved view)', async () => {
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x')) })

    // The user goes Back instead — somewhere we never pushed.
    await urlLandsOn('det=abc', [a])

    await act(async () => { a.result.current.writeParams((sp) => sp.set('sort', 'name:asc')) })
    expect(navigations[1]).toBe('/list?det=abc&sort=name%3Aasc')
  })

  it('hrefWith sees pending changes too, so a paging link keeps the filter', async () => {
    const { a, b } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x')) })

    expect(b.result.current.hrefWith((sp) => sp.set('page', '2'))).toBe('/list?q=x&page=2')
  })

  it('drops every param back to a bare path', async () => {
    url = 'q=x'
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.delete('q')) })
    expect(navigations[0]).toBe('/list')
  })
})

describe('shallow writes during a pending navigation (Next 16.4.3 discards the navigation otherwise)', () => {
  beforeEach(() => {
    url = ''
    window.history.replaceState(null, '', '/')
    navigations.length = 0
    pushes.length = 0
    __resetUrlParamsOptimistic()
  })

  it('shouldUpgradeShallow: only a shallow write on the same path with a navigating write in flight', () => {
    expect(shouldUpgradeShallow({ shallow: true, pathname: '/list', pending: { pathname: '/list', navigating: true } })).toBe(true)
    expect(shouldUpgradeShallow({ shallow: true, pathname: '/list', pending: { pathname: '/list', navigating: false } })).toBe(false)
    expect(shouldUpgradeShallow({ shallow: true, pathname: '/list', pending: null })).toBe(false)
    expect(shouldUpgradeShallow({ shallow: true, pathname: '/list', pending: { pathname: '/other', navigating: true } })).toBe(false)
    expect(shouldUpgradeShallow({ shallow: false, pathname: '/list', pending: { pathname: '/list', navigating: true } })).toBe(false)
  })

  it('a shallow write while a date navigation is pending navigates with BOTH changes', async () => {
    const replace = vi.spyOn(window.history, 'replaceState')
    const { a, b } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => { sp.set('from', '2026-09-01'); sp.set('to', '2026-09-30') }) })
    await act(async () => { b.result.current.writeParams((sp) => sp.set('page', '2'), { shallow: true }) })
    expect(replace).not.toHaveBeenCalled()
    expect(navigations).toEqual([
      '/list?from=2026-09-01&to=2026-09-30',
      '/list?from=2026-09-01&to=2026-09-30&page=2',
    ])
    replace.mockRestore()
  })

  it('once the navigation lands, shallow writes are shallow again', async () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('from', '2026-09-01')) })
    await urlLandsOn('from=2026-09-01', [a])
    await act(async () => { a.result.current.writeParams((sp) => sp.set('page', '3'), { shallow: true }) })
    expect(replace).toHaveBeenCalledWith(null, '', '/list?from=2026-09-01&page=3')
    expect(navigations).toHaveLength(1)
    replace.mockRestore()
  })

  it('a navigating write that changes nothing does not make later shallow writes navigate', async () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
    url = 'from=2026-09-01'
    const { a } = renderTwoControls()
    // Same query as the URL we are already at: a no-op.
    await act(async () => { a.result.current.writeParams((sp) => sp.set('from', '2026-09-01')) })
    await act(async () => { a.result.current.writeParams((sp) => sp.set('page', '2'), { shallow: true }) })
    expect(replace).toHaveBeenCalledWith(null, '', '/list?from=2026-09-01&page=2')
    expect(navigations).toHaveLength(1)
    replace.mockRestore()
  })

  it('a shallow write with push during a pending navigation upgrades to router.push, not pushState', async () => {
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {})
    const { a, b } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('from', '2026-09-01')) })
    await act(async () => { b.result.current.writeParams((sp) => sp.set('page', '2'), { shallow: true, push: true }) })
    expect(pushState).not.toHaveBeenCalled()
    expect(navigations).toEqual(['/list?from=2026-09-01', '/list?from=2026-09-01&page=2'])
    expect(pushes).toEqual(['/list?from=2026-09-01&page=2'])
    pushState.mockRestore()
  })

  it('shallow with nothing in flight stays shallow', async () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x'), { shallow: true }) })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(navigations).toHaveLength(0)
    replace.mockRestore()
  })
})

describe('shallow writes with a live address bar (location pathname matches the hook)', () => {
  beforeEach(() => {
    url = ''
    navigations.length = 0
    pushes.length = 0
    __resetUrlParamsOptimistic()
    seedLive('')
  })

  it('a shallow write while a date navigation is pending navigates with BOTH changes', async () => {
    const replace = vi.spyOn(window.history, 'replaceState')
    const { a, b } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => { sp.set('from', '2026-09-01'); sp.set('to', '2026-09-30') }) })
    await act(async () => { b.result.current.writeParams((sp) => sp.set('page', '2'), { shallow: true }) })
    expect(replace).not.toHaveBeenCalled()
    expect(navigations).toEqual([
      '/list?from=2026-09-01&to=2026-09-30',
      '/list?from=2026-09-01&to=2026-09-30&page=2',
    ])
    replace.mockRestore()
  })

  it('once the navigation lands (location and hook together), shallow writes are shallow again', async () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('from', '2026-09-01')) })
    await liveLandsOn('from=2026-09-01', [a])
    await act(async () => { a.result.current.writeParams((sp) => sp.set('page', '3'), { shallow: true }) })
    expect(replace).toHaveBeenCalledWith(null, '', '/list?from=2026-09-01&page=3')
    expect(navigations).toHaveLength(1)
    replace.mockRestore()
  })

  it('a navigating write that changes nothing does not make later shallow writes navigate', async () => {
    seedLive('from=2026-09-01')
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('from', '2026-09-01')) })
    await act(async () => { a.result.current.writeParams((sp) => sp.set('page', '2'), { shallow: true }) })
    expect(replace).toHaveBeenCalledWith(null, '', '/list?from=2026-09-01&page=2')
    expect(navigations).toHaveLength(1)
    replace.mockRestore()
  })

  it('a shallow write with push during a pending navigation upgrades to router.push, not pushState', async () => {
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {})
    const { a, b } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('from', '2026-09-01')) })
    await act(async () => { b.result.current.writeParams((sp) => sp.set('page', '2'), { shallow: true, push: true }) })
    expect(pushState).not.toHaveBeenCalled()
    expect(navigations).toEqual(['/list?from=2026-09-01', '/list?from=2026-09-01&page=2'])
    expect(pushes).toEqual(['/list?from=2026-09-01&page=2'])
    pushState.mockRestore()
  })

  it('shallow with nothing in flight stays shallow', async () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x'), { shallow: true }) })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(navigations).toHaveLength(0)
    replace.mockRestore()
  })

  it('an intermediate landing: the first of two navigating writes lands, a third builds on the second', async () => {
    const { a, b } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x')) })
    await act(async () => { b.result.current.writeParams((sp) => sp.set('preset', 'p')) })

    await liveLandsOn('q=x', [a, b])

    await act(async () => { a.result.current.writeParams((sp) => sp.set('sort', 'name:asc')) })
    expect(navigations[2]).toBe('/list?q=x&preset=p&sort=name%3Aasc')
  })

  it('Back/Forward: location and hook move to a query the hook never wrote, the next write builds on it', async () => {
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('q', 'x')) })

    await liveLandsOn('det=abc', [a])

    await act(async () => { a.result.current.writeParams((sp) => sp.set('sort', 'name:asc')) })
    expect(navigations[1]).toBe('/list?det=abc&sort=name%3Aasc')
  })

  it('a location on another path is not authoritative: the write builds on the hook url', async () => {
    url = 'q=x'
    History.prototype.replaceState.call(window.history, null, '', '/other?z=1')
    const { a } = renderTwoControls()
    await act(async () => { a.result.current.writeParams((sp) => sp.set('sort', 'name:asc')) })
    expect(navigations).toEqual(['/list?q=x&sort=name%3Aasc'])
  })

  it('a writeParams captured on the FIRST render still keeps a filter that landed since (frozen-callback consumers)', async () => {
    // CiStatsDashboard memoises a drill callback with [] deps, freezing the mount-time writeParams.
    // The closure holds url='' forever, so it is only safe because the write re-reads the address bar.
    const { a } = renderTwoControls()
    const frozen = a.result.current.writeParams
    await act(async () => { a.result.current.writeParams((sp) => sp.set('by', 'week')) })
    await liveLandsOn('by=week', [a])

    await act(async () => { frozen((sp) => sp.set('view', 'cctv'), { push: true, shallow: true }) })
    expect(new URLSearchParams(window.location.search).get('by')).toBe('week')
    expect(new URLSearchParams(window.location.search).get('view')).toBe('cctv')
  })

  it('a landed shallow param survives a navigating write from a hook still holding the old value', async () => {
    const { a } = renderTwoControls()
    // A shallow ?q landed in the address bar, but this hook instance has not re-rendered onto it yet.
    setLocation('q=mcdo')
    await act(async () => { a.result.current.writeParams((sp) => sp.set('asof', '2026-09-01')) })
    expect(navigations).toEqual(['/list?q=mcdo&asof=2026-09-01'])
  })
})
