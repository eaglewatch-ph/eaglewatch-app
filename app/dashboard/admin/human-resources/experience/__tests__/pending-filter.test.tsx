import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup, screen } from '@testing-library/react'
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { ExperienceFilterBar } from '../ExperienceFilterBar'
import { ExperienceTables } from '../ExperienceTables'

const PATH = '/dashboard/admin/human-resources/experience'

// `url` is what useSearchParams() returns: it stays old until a navigation lands, which here it never does.
let url = ''
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn(() => Promise.resolve()) }))

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url),
  usePathname: () => '/dashboard/admin/human-resources/experience',
  useRouter: () => router,
}))

const gained = Array.from({ length: 26 }, (_, i) => ({
  id: `g${i}`, name: `Sample Guard ${i}`, code: null, hireDate: '2026-01-15', isRehire: false,
  detachmentId: null, detachment: 'Sample Site', ewYears: 1, outsideYears: 0, totalYears: 1,
}))

function renderPage(query: string, group: 'det' | 'client' = 'det') {
  url = query
  window.history.replaceState(null, '', query ? `${PATH}?${query}` : PATH)
  // vitest loads the Pages Router <Link>: with a router in context it fires `onNavigate` as the app's <Link> does.
  render(
    <RouterContext.Provider value={router as never}>
      <ExperienceFilterBar detachmentOptions={[{ id: 'd1', name: 'Sample Site' }]} currentDetachment={null} currentScope="ew"
        currentPreset="30d" currentFrom={null} currentTo={null} currentGroup={group} currentClient={null}
        clientOptions={[{ id: 'c1', name: 'Sample Client' }]} />
      <ExperienceTables gained={gained} lost={[]} gainedPage={1} lostPage={1}
        lostReasonLabel={url.includes('reason=') ? 'Resigned' : null} clearReasonHref={PATH}
        lostTenureLabel={null} clearTenureHref={PATH} lostReturnedLabel={null} clearReturnedHref={PATH}
        lostSubReasonLabel={null} clearSubReasonHref={PATH} />
    </RouterContext.Provider>,
  )
}

// The href the browser would follow: read after React's own click handler has run.
let followed = new URL('http://unset')
function follow(e: Event) {
  const a = (e.target as HTMLElement).closest('a')
  if (!a) return
  followed = new URL(a.getAttribute('href') ?? '', 'http://test')
  e.preventDefault()
}

const click = (role: 'button' | 'link', name: string) => fireEvent.click(screen.getByRole(role, { name }))

describe('Experience: actions taken before a filter change lands', () => {
  beforeEach(() => {
    followed = new URL('http://unset')
    router.replace.mockClear()
    router.push.mockClear()
    __resetUrlParamsOptimistic()
    document.addEventListener('click', follow)
  })
  afterEach(() => {
    document.removeEventListener('click', follow)
    cleanup()
  })

  it('exports the just-picked filter, not the one still on screen', () => {
    renderPage('')
    click('button', 'Include outside')
    click('link', 'Export lost')
    expect(Object.fromEntries(followed.searchParams)).toEqual({ scope: 'all', type: 'lost' })
    click('link', 'PDF')
    expect(followed.pathname).toBe(`${PATH}/export-pdf`)
    expect(Object.fromEntries(followed.searchParams)).toEqual({ scope: 'all' })
  })

  it('keeps the just-picked filter when a pager is used', () => {
    renderPage('')
    click('button', '14 days')
    fireEvent.click(screen.getAllByRole('button', { name: 'Next' })[0])
    expect(router.replace).toHaveBeenLastCalledWith(`${PATH}?preset=14d&gained_page=2`, { scroll: false })
  })

  it('leaves a just-cleared Lost filter out of the export, keeping a Back step', () => {
    renderPage('reason=resigned&lost_page=2')
    click('link', 'Clear Resigned filter')
    expect(router.push).toHaveBeenLastCalledWith(PATH, { scroll: false })
    click('link', 'Export lost')
    expect(Object.fromEntries(followed.searchParams)).toEqual({ type: 'lost' })
  })

  // The outgoing picker stays on screen until the grouping change lands.
  const lastReplaced = () => Object.fromEntries(new URL(router.replace.mock.lastCall![0], 'http://test').searchParams)

  it('keeps Client grouping when a client is picked while switching to Detachment', () => {
    renderPage('group=client', 'client')
    click('button', 'Detachment')
    click('button', 'Filter by client')
    fireEvent.click(screen.getByRole('option', { name: 'Sample Client' }))
    expect(lastReplaced()).toEqual({ group: 'client', client: 'c1' })
  })

  it('keeps Detachment grouping when a detachment is picked while switching to Client', () => {
    renderPage('')
    click('button', 'Client')
    click('button', 'Filter by detachment')
    fireEvent.click(screen.getByRole('option', { name: 'Sample Site' }))
    expect(lastReplaced()).toEqual({ detachment: 'd1' })
  })
})
