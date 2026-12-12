import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// A failed obligations read used to render 0 tiles and "No arrival obligations match the current filters": an all-clear for a page
// that never loaded. The page must say it could not load (Retry) instead, inside the same heading frame.

const m = vi.hoisted(() => ({ fail: false, detCount: 0, neq: [] as unknown[][], load: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/deployment/arrival-soundoffs',
}))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({ isArrivalSoundoffGloballyEnabled: () => true }))
vi.mock('@/lib/deployment-soundoff/read', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/deployment-soundoff/read')>()),
  loadArrivalObligations: async (...a: unknown[]) => {
    m.load(...a)
    if (m.fail) throw new Error('Arrival obligations read failed (settings)')
    return []
  },
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/supabase/admin', () => ({
  // the dropdown read pages: order('name') → order('id') → range(from, to), with m.detCount detachments in all
  createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ neq: (...a: unknown[]) => { m.neq.push(a); return { order: () => ({ order: () => ({
    range: async (from: number, to: number) => ({
      data: Array.from({ length: Math.max(0, Math.min(to + 1, m.detCount) - from) }, (_, i) => ({ id: `d${from + i}`, name: `Det ${from + i}` })),
      error: null, status: 200,
    }),
  }) }) } } }) }) }) }),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/licence-posting-flags', () => ({ loadLicenceFlags: async () => new Map() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => 0, getRequestTodayPHT: () => '2026-12-11' }))
vi.mock('../ArrivalFilterBar', () => ({ default: ({ detachments }: { detachments: unknown[] }) => <div>filter bar {detachments.length}</div> }))
vi.mock('../ArrivalSoundoffsClient', () => ({ default: () => <div>No arrival obligations match the current filters.</div> }))
vi.mock('../ArrivalPagination', () => ({ default: () => null }))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => <span>export</span> }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))

import ArrivalSoundoffsPage from '../page'

describe('Arrival sound-off page when the obligations read fails', () => {
  beforeEach(() => { cleanup(); m.fail = false; m.detCount = 0; m.neq = []; m.load.mockClear(); vi.spyOn(console, 'error').mockImplementation(() => {}) })

  it('shows the load-failed alert under the page heading, not an empty list or zero tiles', async () => {
    m.fail = true
    render(await ArrivalSoundoffsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByRole('heading', { level: 1, name: 'Arrival sound-off' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t load the arrival sound-offs/)
    expect(screen.queryByText(/No arrival obligations match/)).toBeNull()
    expect(screen.queryByText('Pending')).toBeNull()
  })

  it('renders the list and tiles when the read works', async () => {
    render(await ArrivalSoundoffsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Pending')).toBeTruthy()
    // Failure caught: the tiles and the list each loading obligations again (every call re-reads the orders and all proofs).
    expect(m.load).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the dropdown read stopped at the first 1,000 rows (a capped reply succeeds), so the table could show a
  // detachment the filter cannot pick.
  it('gives the filter every enabled detachment, past the first 1,000', async () => {
    m.detCount = 1001
    render(await ArrivalSoundoffsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByText('filter bar 1001')).toBeTruthy()
  })

  // Failure caught: the dropdown listed a terminated detachment the table (the reader) never shows, so picking it showed an empty list.
  it('leaves terminated detachments out of the filter, like the reader', async () => {
    render(await ArrivalSoundoffsPage({ searchParams: Promise.resolve({}) }))
    expect(m.neq).toContainEqual(['status', 'terminated'])
  })
})
