import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

// The Planet Sports detachment list and the new-inspection page must not hand an
// SA a form whose site picker is empty (prod has 0 operational PS detachments).
// 0 operational sites -> no link to /det/new + an explanation; >= 1 -> the link.
// A FAILED read is not "none operational": today's behaviour is kept on error.

type Result = { data: unknown; error: unknown }
let detachments: Result = { data: [], error: null }
const CLIENT_OK: Result = { data: { id: 'c-ps' }, error: null }
let clients: Result = CLIENT_OK

// The section gate has its own tests (require-section-view-page, sa-pages-section-gate);
// this file is about the page's own role / scope behaviour.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-sa' })),
}))
// The page renders its form inside ShellOwnerGate: the cookie names the page's own user, so the gate is open.
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => ({ kind: 'user', id: 'u-sa' }) }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))

function client() {
  return {
    from: (table: string) => {
      const result: Result =
        table === 'profiles' ? { data: { status: 'active', roles: ['sa'] }, error: null }
        : table === 'clients' ? clients
        : table === 'detachments' ? detachments
        : { data: [], error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res(result)
          if (prop === 'single') return async () => result
          return () => chain
        },
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-05T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-05',
}))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => <div data-testid="draft-pill" /> }))
vi.mock('@/components/reports/inspection/DetInspectionDashboard', () => ({ default: () => <div>dashboard</div> }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspectionsPsDet: vi.fn() }))
vi.mock(
  '@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/new/SAInspectionDetForm',
  () => ({ default: () => <div>the-form</div> }),
)

import PsDetList from '../inspection/planet-sports/detachments/page'
import NewPsDetPage from '../../planet-sports/inspection/det/new/page'
import { INSPECTION_DETAIL_BASE, INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

const NEW_HREF = `${INSPECTION_DETAIL_BASE.planet_sports_det}/new`
const PAUSED = /No operational Planet Sports detachments/
const SITES = { data: [{ id: 'd1', name: 'PS Alabang' }], error: null }

function hrefs() {
  return screen.queryAllByRole('link').map((a) => a.getAttribute('href'))
}

const HINT = /A new inspection needs an operational Planet Sports detachment to be filed against\./

beforeEach(() => { detachments = { data: [], error: null }; clients = CLIENT_OK })

describe('PS detachment list — "+ New Inspection"', () => {
  it('with 0 operational sites: no link to /det/new, a disabled control, and a visible explanation', async () => {
    render(await PsDetList())
    expect(hrefs()).not.toContain(NEW_HREF)
    const btn = screen.getByText('+ New Inspection')
    expect(btn.closest('a')).toBeNull()
    expect(btn.closest('[aria-disabled="true"]')).not.toBeNull()
    // role="link" is what makes assistive tech announce it as a disabled link.
    expect(btn.getAttribute('role')).toBe('link')
    expect(btn.getAttribute('aria-disabled')).toBe('true')
    expect(btn.getAttribute('aria-describedby')).toBe('ps-det-new-paused')
    expect(document.getElementById('ps-det-new-paused')?.textContent).toMatch(PAUSED)
    expect(screen.getByText(PAUSED)).toBeTruthy()
    expect(document.getElementById('ps-det-new-paused')?.textContent).toMatch(HINT)
    // No saved-draft pill while paused: its resume link would open the dead form.
    expect(screen.queryByTestId('draft-pill')).toBeNull()
  })

  it('with >= 1 operational site: the link is present and no explanation shows', async () => {
    detachments = SITES
    render(await PsDetList())
    expect(hrefs()).toContain(NEW_HREF)
    expect(screen.getByText('+ New Inspection').closest('a')).not.toBeNull()
    expect(screen.queryByText(PAUSED)).toBeNull()
    expect(screen.getByTestId('draft-pill')).toBeTruthy()
  })

  it('when the sites read FAILS: keeps today\'s behaviour (link present, no "paused" claim)', async () => {
    detachments = { data: null, error: { message: 'boom' } }
    render(await PsDetList())
    expect(screen.getByTestId('draft-pill')).toBeTruthy()
    expect(hrefs()).toContain(NEW_HREF)
    expect(screen.queryByText(PAUSED)).toBeNull()
  })
})

describe('when the Planet Sports client lookup FAILS (never paused, never an unscoped picker)', () => {
  const BAD_CLIENTS: [string, Result][] = [
    ['errors', { data: null, error: { message: 'boom' } }],
    ['returns no row', { data: null, error: null }],
  ]
  // Other clients' operational sites must never reach the picker or flip the verdict.
  it.each(BAD_CLIENTS)('list page, clients lookup %s: link and draft pill stay, no "paused" claim', async (_l, c) => {
    clients = c
    detachments = SITES
    render(await PsDetList())
    expect(hrefs()).toContain(NEW_HREF)
    expect(screen.getByTestId('draft-pill')).toBeTruthy()
    expect(screen.queryByText(PAUSED)).toBeNull()
  })

  it.each(BAD_CLIENTS)('list page, clients lookup %s and no sites: still not "paused"', async (_l, c) => {
    clients = c
    detachments = { data: [], error: null }
    render(await PsDetList())
    expect(hrefs()).toContain(NEW_HREF)
    expect(screen.queryByText(PAUSED)).toBeNull()
  })

  it.each(BAD_CLIENTS)('new page, clients lookup %s: the form (the existing error behaviour), no empty state', async (_l, c) => {
    clients = c
    detachments = { data: [], error: null }
    render(await NewPsDetPage())
    expect(screen.getByText('the-form')).toBeTruthy()
    expect(screen.queryByText(PAUSED)).toBeNull()
  })
})

describe('PS new-inspection page', () => {
  it('with 0 operational sites: an empty state with the explanation and a way back, not the form', async () => {
    render(await NewPsDetPage())
    expect(screen.queryByText('the-form')).toBeNull()
    expect(screen.getByText(PAUSED)).toBeTruthy()
    expect(hrefs()).toContain(INSPECTION_LIST_PATH.planet_sports_det)
    expect(document.body.textContent).toMatch(HINT)
    expect(screen.getByText(/A draft you saved is kept for 7 days\./)).toBeTruthy()
    expect(screen.queryByText(/will come back/)).toBeNull()
  })

  it('with >= 1 operational site: the form, no empty state', async () => {
    detachments = SITES
    render(await NewPsDetPage())
    expect(screen.getByText('the-form')).toBeTruthy()
    expect(screen.queryByText(PAUSED)).toBeNull()
  })

  it('when the sites read FAILS: still the form (an errored fetch is not "no sites")', async () => {
    detachments = { data: null, error: { message: 'boom' } }
    render(await NewPsDetPage())
    expect(screen.getByText('the-form')).toBeTruthy()
    expect(screen.queryByText(PAUSED)).toBeNull()
  })
})
