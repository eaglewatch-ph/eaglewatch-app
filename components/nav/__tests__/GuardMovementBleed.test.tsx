// The Guard Movements tab bar and filter-chip row bleed to the page edge with
// negative margins. They must match the page gutter (WIDE_PAGE = px-4 sm:px-6):
// a flat -mx-6 overshot a 390px viewport by 8px and scrolled the page sideways.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

const nav = vi.hoisted(() => ({ pathname: '/dashboard/admin/deployment/guard-movement', q: 'abc' }))
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.q ? { q: nav.q } : {}),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({ writeParams: vi.fn(), replaceWith: vi.fn() }),
}))
vi.mock('@/lib/nav/nav-count-action', () => ({ refreshNavCount: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ channel: () => ({ on: () => ({ subscribe: () => ({}) }) }), removeChannel: vi.fn() }) }))

import { WIDE_PAGE } from '@/lib/ui/page-width'
import GuardMovementTabBar from '../GuardMovementTabBar'
import GuardMovementFilterChips from '../GuardMovementFilterChips'

afterEach(() => cleanup())

// Phone gutter / sm-and-up gutter, read off the page container constant.
const phoneGutter = /\bpx-(\d+)\b/.exec(WIDE_PAGE)?.[1]
const smGutter = /\bsm:px-(\d+)\b/.exec(WIDE_PAGE)?.[1]

function bleedClasses(el: Element) {
  const cls = el.className.split(/\s+/)
  return {
    phoneMargin: cls.find((c) => /^-mx-\d+$/.test(c))?.slice(4),
    smMargin: cls.find((c) => /^sm:-mx-\d+$/.test(c))?.slice(7),
    phonePad: cls.find((c) => /^px-\d+$/.test(c))?.slice(3),
    smPad: cls.find((c) => /^sm:px-\d+$/.test(c))?.slice(6),
  }
}

describe('Guard Movements negative-margin bleed matches the page gutter', () => {
  it('the page container really is px-4 sm:px-6 (guards the premise)', () => {
    expect(phoneGutter).toBe('4')
    expect(smGutter).toBe('6')
  })

  it('tab bar bleeds exactly the gutter at phone width and from sm up', () => {
    const { container } = render(<GuardMovementTabBar />)
    const root = container.firstElementChild as Element
    expect(bleedClasses(root)).toEqual({
      phoneMargin: phoneGutter, smMargin: smGutter, phonePad: phoneGutter, smPad: smGutter,
    })
    expect(root.className).not.toMatch(/(^|\s)-mx-6(\s|$)/)
  })

  it('filter-chip row bleeds exactly the gutter at phone width and from sm up', () => {
    const { container } = render(<GuardMovementFilterChips today="2026-10-12" />)
    const root = container.firstElementChild as Element
    expect(bleedClasses(root)).toEqual({
      phoneMargin: phoneGutter, smMargin: smGutter, phonePad: phoneGutter, smPad: smGutter,
    })
    expect(root.className).not.toMatch(/(^|\s)-mx-6(\s|$)/)
  })
})

// #2608: a search typed on one tab must not ride to tabs whose page ignores it (Report, Import),
// where a "Search" chip would claim a filter that is not applied.
describe('the carried search only reaches tabs that apply it', () => {
  it('Queue and Out Guards links carry q; the Report link does not', () => {
    const { container } = render(<GuardMovementTabBar showImport />)
    const href = (label: string) => Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.startsWith(label))?.getAttribute('href')
    expect(href('Queue')).toContain('q=abc')
    expect(href('Out Guards')).toContain('q=abc')
    expect(href('Report')).not.toContain('q=')
    expect(href('Import')).not.toContain('q=')
  })

  it('offers no Restore for a saved tracker snapshot whose only key is the retired "missing" flag', () => {
    nav.pathname = '/dashboard/admin/deployment/guard-movement/tracker'
    nav.q = ''
    window.localStorage.setItem('gm:lastfilter:/dashboard/admin/deployment/guard-movement/tracker', JSON.stringify({ missing: '1' }))
    const { queryByText } = render(<GuardMovementFilterChips today="2026-10-12" />)
    expect(queryByText(/Restore last filters/i)).toBeNull()
    window.localStorage.removeItem('gm:lastfilter:/dashboard/admin/deployment/guard-movement/tracker')
    nav.pathname = '/dashboard/admin/deployment/guard-movement'
    nav.q = 'abc'
  })

  it('no Search chip on the Report tab even when the URL carries q', () => {
    nav.pathname = '/dashboard/admin/deployment/guard-movement/deployment-report'
    const { queryByText } = render(<GuardMovementFilterChips today="2026-10-12" />)
    expect(queryByText('abc')).toBeNull()
    nav.pathname = '/dashboard/admin/deployment/guard-movement'
  })
})
