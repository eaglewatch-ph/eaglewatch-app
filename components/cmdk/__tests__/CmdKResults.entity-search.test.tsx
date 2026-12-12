/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

const m = vi.hoisted(() => ({
  searchEmployees: vi.fn(async () => [] as unknown[]),
  searchDetachments: vi.fn(async () => [] as unknown[]),
  searchClients: vi.fn(async () => [] as unknown[]),
  searchPortalEntities: vi.fn(async () => ({ portal: 'sa', people: [] as unknown[], sites: [] as unknown[] })),
  getPinned: vi.fn(async () => [] as unknown[]),
}))
const nav = vi.hoisted(() => ({ push: vi.fn() as (href: string) => void }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: (h: string) => nav.push(h) }), usePathname: () => '/dashboard' }))
vi.mock('../useCommandActions', () => ({ useCommandActions: () => ({}), useCommandAvailable: () => () => true }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: m.searchEmployees }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: m.searchDetachments }))
vi.mock('@/lib/client-search', () => ({ searchClients: m.searchClients }))
vi.mock('@/lib/cmdk/portal-search', () => ({ searchPortalEntities: m.searchPortalEntities }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({
  getPinnedDetachments: m.getPinned,
  unpinDetachment: vi.fn(),
}))

import { Command } from '@/components/ui/command'
import { CmdKProvider } from '../CmdKProvider'
import { CmdKResults } from '../CmdKResults'
import { CmdKInput } from '../CmdKInput'

beforeEach(() => {
  // cmdk scrolls the selected item into view; jsdom has no layout.
  Element.prototype.scrollIntoView = vi.fn()
  vi.useFakeTimers()
  localStorage.clear()
  m.searchEmployees.mockClear()
  m.searchDetachments.mockClear()
  m.searchClients.mockClear()
  m.searchPortalEntities.mockClear()
  m.getPinned.mockClear()
})
/** Pose as a phone-width viewport: the placeholder hook reads matchMedia. */
function setNarrow(narrow: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: narrow, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as { matchMedia?: unknown }).matchMedia })

const PAGES = [{ href: '/dashboard/guard-home', label: 'Guard Home', sectionKey: null }, { href: '/dashboard/admin/clients/companies', label: 'Companies', sectionKey: 'clients' }]

function ui(entitySearch: boolean, input: string, entityMode?: 'admin' | 'portal', pages = PAGES) {
  return (
    <CmdKProvider userId="u1" entitySearch={entitySearch} entityMode={entityMode}
      pages={pages} commands={[]}>
      <Command shouldFilter={false}><CmdKResults input={input} commandMode={false} /></Command>
    </CmdKProvider>
  )
}

async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(300) })
}

describe('non-admin palette (entitySearch false)', () => {
  it('never calls the entity searches and shows no loading state', async () => {
    render(ui(false, 'guard'))
    // Right after typing: an admin would already show the loading bar here.
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByText('Searching…')).toBeNull()
    await settle()
    expect(m.searchEmployees).not.toHaveBeenCalled()
    expect(m.searchDetachments).not.toHaveBeenCalled()
    expect(m.searchClients).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByText('Searching…')).toBeNull()
    expect(screen.getByText('Pages')).toBeTruthy()
    expect(screen.getByText('Guard Home')).toBeTruthy()
  })

  it('shows no Pinned group, even with an empty input', () => {
    render(ui(false, ''))
    expect(screen.queryByText('Pinned')).toBeNull()
  })

  it('an unmatched query says "No results." immediately', () => {
    render(ui(false, 'zzz'))
    expect(screen.getByText('No results.')).toBeTruthy()
  })

  it('input placeholder offers pages and > actions only', () => {
    render(
      <CmdKProvider userId="u1" entitySearch={false} pages={PAGES} commands={[]}>
        <Command shouldFilter={false}><CmdKInput onChange={() => {}} /></Command>
      </CmdKProvider>,
    )
    expect(screen.getByPlaceholderText('Search pages, or type > for actions…')).toBeTruthy()
  })
})

describe('admin palette (entitySearch true)', () => {
  it('searches people and detachments once after the 150 ms debounce', async () => {
    render(ui(true, 'guard'))
    expect(m.searchEmployees).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toBeTruthy() // loading bar while debouncing
    await settle()
    expect(m.searchEmployees).toHaveBeenCalledTimes(1)
    expect(m.searchDetachments).toHaveBeenCalledTimes(1)
    expect(m.searchClients).toHaveBeenCalledTimes(1)
    expect(m.searchClients).toHaveBeenCalledWith('guard', { limit: 8 })
  })

  it('skips the company search for a viewer whose palette has no Companies page (B2-6)', async () => {
    render(ui(true, 'omega', undefined, PAGES.filter((p) => p.href !== '/dashboard/admin/clients/companies')))
    await settle()
    expect(m.searchDetachments).toHaveBeenCalledTimes(1)
    expect(m.searchClients).not.toHaveBeenCalled()
  })

  // The Pinned group itself is covered in CmdKResults.pinned.test.tsx.
  it('shows no Pinned group before any pins have loaded', () => {
    render(ui(true, ''))
    expect(screen.queryByText('Pinned')).toBeNull()
  })

  it('keeps the admin placeholder', () => {
    render(
      <CmdKProvider userId="u1" entitySearch pages={PAGES} commands={[]}>
        <Command shouldFilter={false}><CmdKInput onChange={() => {}} /></Command>
      </CmdKProvider>,
    )
    expect(screen.getByPlaceholderText('Search people, detachments, pages, or type > for commands…')).toBeTruthy()
  })
})

describe('admin palette: Companies group', () => {
  it('lists a company as "Name (53)" linking to its Companies row, and picks it', async () => {
    m.searchClients.mockResolvedValueOnce([
      { id: 'c1', name: 'Omega Healthcare', client_number: 53 },
      { id: 'c2', name: 'Omega Dental', client_number: null },
    ])
    render(ui(true, '53', 'admin'))
    await settle()
    expect(screen.getByText('Companies · 2')).toBeTruthy()
    const row = screen.getByText('Omega Healthcare (53)')
    expect(screen.getByText('Omega Dental')).toBeTruthy() // no number -> plain name
    await act(async () => { row.click() })
    expect(nav.push).toHaveBeenCalledWith('/dashboard/admin/clients/companies?client=c1')
  })

  it('a company hit alone clears "No results." and the Searching row', async () => {
    m.searchClients.mockResolvedValueOnce([{ id: 'c1', name: 'Omega Healthcare', client_number: 53 }])
    render(ui(true, 'omega', 'admin'))
    await settle()
    expect(screen.queryByText('No results.')).toBeNull()
    expect(screen.getByText('Omega Healthcare (53)')).toBeTruthy()
  })

  it('a failed company search leaves people and sites visible', async () => {
    m.searchClients.mockRejectedValueOnce(new Error('boom'))
    m.searchDetachments.mockResolvedValueOnce([{ id: 'd1', name: 'Ayala Store', city: null, area: null, status: null, client_name: null }])
    render(ui(true, 'ayala', 'admin'))
    await settle()
    expect(screen.getByText('Ayala Store')).toBeTruthy()
    expect(screen.queryByText(/^Companies/)).toBeNull()
  })
})

describe('portal palette (entitySearch true, entityMode portal)', () => {
  const HITS = {
    portal: 'sa',
    people: [{ id: 'e1', label: 'Dela Cruz, Juan', meta: '1234 · Ayala Store', href: '/dashboard/reports/securityassistant/uir/guards/e1/history' }],
    sites: [{ id: 'd1', label: 'Ayala Store', meta: 'McDonalds · Makati', href: '/dashboard/reports/securityassistant/mcdonalds/stores?q=Ayala+Store' }],
  }

  it('searches through searchPortalEntities once (after the debounce) and never the admin actions', async () => {
    m.searchPortalEntities.mockResolvedValueOnce(HITS)
    render(ui(true, '  guard ', 'portal'))
    expect(m.searchPortalEntities).not.toHaveBeenCalled()
    await settle()
    expect(m.searchPortalEntities).toHaveBeenCalledTimes(1)
    expect(m.searchPortalEntities).toHaveBeenCalledWith('guard', { limit: 8 })
    expect(m.searchEmployees).not.toHaveBeenCalled()
    expect(m.searchDetachments).not.toHaveBeenCalled()
    expect(m.searchClients).not.toHaveBeenCalled()
  })

  it('keeps the bio/dar/dmc keywords literal (no admin scopes): the whole text is the query', async () => {
    const pages = [{ href: '/dashboard/admin/manhour/biometrics', label: 'Biometrics Audit', sectionKey: null }]
    render(
      <CmdKProvider userId="u1" entitySearch entityMode="portal" pages={pages} commands={[]}>
        <Command shouldFilter={false}><CmdKResults input="bio Ayala" commandMode={false} /></Command>
      </CmdKProvider>,
    )
    await settle()
    expect(m.searchPortalEntities).toHaveBeenCalledWith('bio Ayala', { limit: 8 })
  })

  it('renders the hits with the hrefs the server returned (no admin hrefs) under People and Sites', async () => {
    m.searchPortalEntities.mockResolvedValueOnce(HITS)
    render(ui(true, 'ayala', 'portal'))
    await settle()
    expect(screen.getByText('People · 1')).toBeTruthy()
    expect(screen.getByText('Sites · 1')).toBeTruthy()
    expect(screen.getByText('Dela Cruz, Juan')).toBeTruthy()
    expect(screen.getByText('Ayala Store')).toBeTruthy()
    expect(screen.queryByText(/Detachments ·/)).toBeNull()
  })

  it('navigates to the returned href when a hit is picked', async () => {
    const push = vi.fn()
    nav.push = push
    m.searchPortalEntities.mockResolvedValueOnce(HITS)
    render(ui(true, 'ayala', 'portal'))
    await settle()
    await act(async () => { screen.getByText('Ayala Store').click() })
    expect(push).toHaveBeenCalledWith('/dashboard/reports/securityassistant/mcdonalds/stores?q=Ayala+Store')
  })

  it('shows no Pinned group on an empty input (pins are never read in portal mode — see CmdKProvider.pinned)', async () => {
    render(ui(true, '', 'portal'))
    await settle()
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(m.getPinned).not.toHaveBeenCalled()
  })

  it('input placeholder names sites, not detachments', () => {
    render(
      <CmdKProvider userId="u1" entitySearch entityMode="portal" pages={PAGES} commands={[]}>
        <Command shouldFilter={false}><CmdKInput onChange={() => {}} /></Command>
      </CmdKProvider>,
    )
    expect(screen.getByPlaceholderText('Search people, sites, pages, or type > for commands…')).toBeTruthy()
  })

  describe('phone-width viewport', () => {
    const renderInput = (props: { entitySearch: boolean; entityMode?: 'admin' | 'portal' }) =>
      render(
        <CmdKProvider userId="u1" pages={PAGES} commands={[]} {...props}>
          <Command shouldFilter={false}><CmdKInput onChange={() => {}} /></Command>
        </CmdKProvider>,
      )

    it.each([
      ['portal', { entitySearch: true, entityMode: 'portal' as const }, 'Search people, sites, pages…'],
      ['admin', { entitySearch: true, entityMode: 'admin' as const }, 'Search people, detachments, pages…'],
      ['non-admin', { entitySearch: false }, 'Search pages…'],
    ])('%s: a short placeholder that fits, with a stable accessible name', (_n, props, want) => {
      setNarrow(true)
      renderInput(props)
      const input = screen.getByPlaceholderText(want)
      expect(input.getAttribute('aria-label')).toBeTruthy()
      expect(input.getAttribute('placeholder')).not.toContain('type >')
    })

    it('the accessible name is the same on a phone and on a wide screen', () => {
      setNarrow(true)
      const phone = renderInput({ entitySearch: true, entityMode: 'portal' })
      const narrowName = screen.getByRole('combobox').getAttribute('aria-label')
      phone.unmount()
      setNarrow(false)
      renderInput({ entitySearch: true, entityMode: 'portal' })
      expect(screen.getByRole('combobox').getAttribute('aria-label')).toBe(narrowName)
    })
  })
})
