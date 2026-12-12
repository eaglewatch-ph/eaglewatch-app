import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

const nav = vi.hoisted(() => ({ pathname: '/' }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))

import HubTabBar from '../HubTabBar'
import { HUBS } from '@/lib/nav/hubs'

afterEach(() => cleanup())

const tabs = [...HUBS['manhour-checks'].tabs]

describe('HubTabBar', () => {
  it('is a named nav landmark of links, with aria-current on exactly the current tab', () => {
    nav.pathname = '/dashboard/admin/manhour/manpower-deviation'
    render(<HubTabBar label="Manhour Checks" tabs={tabs} />)
    const bar = screen.getByRole('navigation', { name: 'Manhour Checks' })
    const links = Array.from(bar.querySelectorAll('a'))
    expect(links.map((a) => a.textContent)).toEqual(['Biometrics Audit', 'Manpower Deviation', 'Single-Post Recon'])
    expect(links.map((a) => a.getAttribute('aria-current'))).toEqual([null, 'page', null])
    expect(links.map((a) => a.getAttribute('href'))).toEqual(tabs.map((t) => t.href))
    // Mobile: the strip scrolls sideways instead of wrapping or overflowing the page.
    expect(bar.querySelector('div')!.className).toContain('overflow-x-auto')
    // Keyboard: real links, in the tab order, with a visible focus ring.
    for (const a of links) {
      expect(a.getAttribute('tabindex')).not.toBe('-1')
      expect(a.className).toContain('focus-visible:ring-2')
    }
  })

  it('lights Biometrics Audit on its Crosscheck Trends view', () => {
    nav.pathname = '/dashboard/admin/manhour/crosscheck-trends'
    render(<HubTabBar label="Manhour Checks" tabs={tabs} />)
    expect(screen.getByRole('link', { name: 'Biometrics Audit' }).getAttribute('aria-current')).toBe('page')
  })

  it('renders nothing off its tab pages (detail page, or another hub on the same layout)', () => {
    for (const p of ['/dashboard/admin/manhour/biometrics/b1', '/dashboard/admin/manhour/dmc', '/dashboard/admin/manhour/archive']) {
      nav.pathname = p
      const { container } = render(<HubTabBar label="Manhour Checks" tabs={tabs} />)
      expect(container.innerHTML, p).toBe('')
      cleanup()
    }
  })
})
