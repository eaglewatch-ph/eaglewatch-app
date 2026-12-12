import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// The dashboard layout mounts this for every /dashboard page; the portal layout
// (nested inside it) mounts its own. skipPrefixes keeps the two from both
// scanning the same page, instead of leaning on reportLayoutOverflow's
// module-level dedupe race.

const mocks = vi.hoisted(() => ({
  pathname: '/dashboard/admin',
  reportLayoutOverflow: vi.fn(),
  reportIfCovered: vi.fn(),
}))

vi.mock('next/navigation', () => ({ usePathname: () => mocks.pathname }))
vi.mock('@/lib/monitoring/layout-overflow', () => ({
  reportLayoutOverflow: mocks.reportLayoutOverflow,
  reportIfCovered: mocks.reportIfCovered,
}))

import LayoutOverflowWatch from '../LayoutOverflowWatch'

const PORTAL = '/dashboard/supervisors-portal'

beforeEach(() => {
  vi.useFakeTimers()
  // No requestIdleCallback in jsdom: the scan runs straight after SETTLE_MS.
  mocks.reportLayoutOverflow.mockClear()
  mocks.reportIfCovered.mockClear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function scanAfterSettle() {
  vi.advanceTimersByTime(5000)
}

describe('LayoutOverflowWatch', () => {
  it('scans once the layout has settled, under its own surface tag', () => {
    mocks.pathname = '/dashboard/admin'
    render(<LayoutOverflowWatch surface="dashboard" skipPrefixes={[PORTAL]} />)
    expect(mocks.reportLayoutOverflow).not.toHaveBeenCalled()
    scanAfterSettle()
    expect(mocks.reportLayoutOverflow).toHaveBeenCalledTimes(1)
    expect(mocks.reportLayoutOverflow).toHaveBeenCalledWith('dashboard')
    expect(mocks.reportIfCovered).toHaveBeenCalledWith(null, 'notification-bell', 'dashboard')
  })

  it('does not scan while the tab is hidden (a background tab has no real viewport)', () => {
    mocks.pathname = '/dashboard/admin'
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    render(<LayoutOverflowWatch surface="dashboard" skipPrefixes={[PORTAL]} />)
    scanAfterSettle()
    expect(mocks.reportLayoutOverflow).not.toHaveBeenCalled()
    expect(mocks.reportIfCovered).not.toHaveBeenCalled()
    hidden.mockRestore()
  })

  it.each([PORTAL, `${PORTAL}/notifications`, `${PORTAL}/roster/x`])(
    'does not scan %s when that prefix is skipped',
    (pathname) => {
      mocks.pathname = pathname
      render(<LayoutOverflowWatch surface="dashboard" skipPrefixes={[PORTAL]} />)
      scanAfterSettle()
      expect(mocks.reportLayoutOverflow).not.toHaveBeenCalled()
      expect(mocks.reportIfCovered).not.toHaveBeenCalled()
    },
  )

  it('matches on a path segment, not a bare string prefix', () => {
    mocks.pathname = `${PORTAL}-archive`
    render(<LayoutOverflowWatch surface="dashboard" skipPrefixes={[PORTAL]} />)
    scanAfterSettle()
    expect(mocks.reportLayoutOverflow).toHaveBeenCalledTimes(1)
  })

  it('the portal watch (no skipPrefixes) still scans portal pages', () => {
    mocks.pathname = `${PORTAL}/notifications`
    render(<LayoutOverflowWatch surface="supervisors-portal" />)
    scanAfterSettle()
    expect(mocks.reportLayoutOverflow).toHaveBeenCalledWith('supervisors-portal')
  })

  it('a fresh skipPrefixes array each render does not restart the settle timer', () => {
    mocks.pathname = '/dashboard/admin'
    const { rerender } = render(<LayoutOverflowWatch surface="dashboard" skipPrefixes={[PORTAL]} />)
    vi.advanceTimersByTime(3000)
    rerender(<LayoutOverflowWatch surface="dashboard" skipPrefixes={[PORTAL]} />)
    vi.advanceTimersByTime(1500)
    expect(mocks.reportLayoutOverflow).toHaveBeenCalledTimes(1)
  })
})

// Every behavioural test above passes just as happily when the watch is
// mounted NOWHERE, and the dashboard-wide mount is the point of the change. A
// source assertion is crude, but rendering an App Router layout in jsdom would
// need the auth/RSC stack (same reasoning as SiteDataBlockedBanner.inline.test).
describe('LayoutOverflowWatch mounts', () => {
  const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

  it('the dashboard layout watches every /dashboard page except the portal', () => {
    const layout = src('app/dashboard/layout.tsx')
    expect(layout).toMatch(/import LayoutOverflowWatch from '@\/components\/monitoring\/LayoutOverflowWatch'/)
    expect(layout).toMatch(/<LayoutOverflowWatch surface="dashboard" skipPrefixes=\{\[PORTAL_BASE\]\} \/>/)
  })

  it('PORTAL_BASE is the portal prefix the portal layout watches', async () => {
    const { PORTAL_BASE } = await import('@/components/nav/portal-nav-config')
    expect(PORTAL_BASE).toBe(PORTAL)
    expect(src('app/dashboard/supervisors-portal/layout.tsx')).toMatch(/<LayoutOverflowWatch surface="supervisors-portal" \/>/)
  })
})
