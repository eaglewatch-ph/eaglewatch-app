import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useUrlParams, __resetUrlParamsOptimistic } from './use-url-params'

// Store Shifts → Dashboard: the search box (useStoreListUrlState) writes ?q SHALLOW, then AuthAsOfBar —
// a separate component with its own useUrlParams() instance — writes ?asof by NAVIGATING.
// `url` is what useSearchParams() returns at render time; the browser address bar is jsdom's real location.
let url = ''
const navigations: string[] = []

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url),
  usePathname: () => '/list',
  useRouter: () => ({
    replace: (href: string) => { navigations.push(href) },
    push: (href: string) => { navigations.push(href) },
  }),
}))

describe('useUrlParams: a lagging sibling instance must not drop a landed shallow write', () => {
  beforeEach(() => {
    url = ''
    navigations.length = 0
    window.history.replaceState(null, '', '/list')
    __resetUrlParamsOptimistic()
  })

  it('control: both instances re-render after the shallow write -> asof keeps q', async () => {
    const search = renderHook(() => useUrlParams())
    const asOfBar = renderHook(() => useUrlParams())
    await act(async () => { search.result.current.writeParams((sp) => sp.set('q', 'mcdo'), { shallow: true }) })
    expect(window.location.search).toBe('?q=mcdo') // the History API moved the address bar synchronously
    url = 'q=mcdo'
    await act(async () => { search.rerender(); asOfBar.rerender() })
    await act(async () => { asOfBar.result.current.writeParams((sp) => sp.set('asof', '2026-09-01')) })
    expect(navigations).toEqual(['/list?q=mcdo&asof=2026-09-01'])
  })

  it('BUG: instance A catches up (clears the optimistic copy) while instance B still holds the pre-q closure', async () => {
    const search = renderHook(() => useUrlParams())   // search box
    const asOfBar = renderHook(() => useUrlParams())  // AuthAsOfBar
    await act(async () => { search.result.current.writeParams((sp) => sp.set('q', 'mcdo'), { shallow: true }) })
    expect(window.location.search).toBe('?q=mcdo')

    // useSearchParams moves for A only (B is e.g. not yet hydrated / in a lower-priority render):
    url = 'q=mcdo'
    await act(async () => { search.rerender() }) // A's effect: url === optimistic.latest -> module `optimistic = null`

    // B's writeParams closure still has url = '' and there is no optimistic copy left to repair it.
    await act(async () => { asOfBar.result.current.writeParams((sp) => sp.set('asof', '2026-09-01')) })
    expect(navigations).toEqual(['/list?q=mcdo&asof=2026-09-01'])
  })

  it('B lagging, A has NOT yet re-rendered either (optimistic still set) -> fine already', async () => {
    const search = renderHook(() => useUrlParams())
    const asOfBar = renderHook(() => useUrlParams())
    await act(async () => { search.result.current.writeParams((sp) => sp.set('q', 'mcdo'), { shallow: true }) })
    await act(async () => { asOfBar.result.current.writeParams((sp) => sp.set('asof', '2026-09-01')) })
    expect(navigations).toEqual(['/list?q=mcdo&asof=2026-09-01'])
  })
})
