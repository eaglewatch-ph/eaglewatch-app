import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

let pathname = '/dashboard/admin/deployment/statistics'
let query = ''
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(query),
}))

import DeploymentStatisticsTabBar from '../DeploymentStatisticsTabBar'

const activeTabs = () =>
  screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.textContent)

afterEach(() => {
  cleanup()
  pathname = '/dashboard/admin/deployment/statistics'
  query = ''
})

describe('DeploymentStatisticsTabBar', () => {
  it('Overview is active on the section root, a sub-tab on its own path', () => {
    render(<DeploymentStatisticsTabBar />)
    expect(activeTabs()).toEqual(['Overview'])
    cleanup()
    pathname = '/dashboard/admin/deployment/statistics/manual'
    render(<DeploymentStatisticsTabBar />)
    expect(activeTabs()).toEqual(['Manual Entry'])
  })

  it('the Past digests page is not a tab: no tab is active, and the digests page params are not carried onto the tabs', () => {
    pathname = '/dashboard/admin/deployment/statistics/digests'
    query = 'preview=hr&show=all'
    render(<DeploymentStatisticsTabBar />)
    expect(activeTabs()).toEqual([])
    expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('href')).toBe('/dashboard/admin/deployment/statistics')
  })

  it('range params still travel between the real tabs', () => {
    query = 'range=ytd'
    render(<DeploymentStatisticsTabBar />)
    expect(screen.getByRole('link', { name: 'Movements' }).getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/movements?range=ytd')
  })
})
