import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'

// The site link (and the Prev/Next hrefs handed to the footer) must be built from useSearchParams() (the same on the server render and on hydration), never from
// window.location during render: a server render has no window, so it would drop the tab and the cross-tab scope from the link.
const nav = vi.hoisted(() => ({ search: '' }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('../renewed-actions', () => ({ loadRenewedPageAction: vi.fn() }))
vi.mock('../renewed-export-actions', () => ({ exportRenewedRows: vi.fn() }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

import RenewedSection from '../RenewedSection'

const row = {
  id: 'a', employeeId: 'e-1', guardName: 'Synthetic Guard', guardCode: 'G-1', detachmentName: 'Det A', detachmentId: 'd1', docKey: 'lesc' as const,
  oldExpiry: '2026-01-01', newExpiry: '2028-01-01', renewedOn: '2026-11-02', source: 'hand' as const, scan: 'none' as const,
}

describe('RenewedSection links come from useSearchParams, not window.location', () => {
  it('the site link sets sel and keeps tab / detachment / rw from the search params even though window.location.search is empty', () => {
    nav.search = '?tab=overview&detachment=d9&rw=30'
    window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
    expect(window.location.search).toBe('')
    render(<RenewedSection rows={[row]} total={1} windowDays={30} page={1} />)
    const href = screen.getByRole('link', { name: 'Expired documents at this site' }).getAttribute('href') ?? ''
    expect(href.endsWith('#by-detachment')).toBe(true)
    const qs = new URLSearchParams(href.slice(1, href.indexOf('#')))
    expect(qs.get('sel')).toBe('d1')
    expect(qs.get('tab')).toBe('overview')
    expect(qs.get('detachment')).toBe('d9')
    expect(qs.get('rw')).toBe('30')
  })

  it('a server render (no window at all) builds the same link, keeping tab / detachment / rw', () => {
    nav.search = '?tab=overview&detachment=d9&rw=30'
    vi.stubGlobal('window', undefined)
    let html = ''
    try {
      html = renderToString(<RenewedSection rows={[row]} total={1} windowDays={30} page={1} />)
    } finally {
      vi.unstubAllGlobals()
    }
    const m = /href="([^"]*#by-detachment)"/.exec(html)
    expect(m).not.toBeNull()
    const href = (m?.[1] ?? '').replace(/&amp;/g, '&')
    const qs = new URLSearchParams(href.slice(1, href.indexOf('#')))
    expect(qs.get('sel')).toBe('d1')
    expect(qs.get('tab')).toBe('overview')
    expect(qs.get('detachment')).toBe('d9')
    expect(qs.get('rw')).toBe('30')
  })
})
