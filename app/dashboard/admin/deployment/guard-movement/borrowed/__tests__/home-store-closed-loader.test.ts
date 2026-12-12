import { beforeEach, describe, expect, it, vi } from 'vitest'

// Closed-store checks (3b-1 B3): the Borrowed page derives `homeClosed` at read time from the loan's home-store embed
// (detachments!prior_detachment_id, h26) when the store is terminated. Open loans only; no new column; the closing day rides along.

const state = vi.hoisted(() => ({
  main: { data: [] as unknown[], error: null as unknown },
  selects: [] as string[],
  captured: null as null | Record<string, unknown>,
}))

function makeQuery(table: string) {
  const q: Record<string, unknown> = {}
  q.select = (s: string) => { if (table === 'guard_movement_reports') state.selects.push(s); return q }
  q.eq = () => q
  q.is = () => q
  q.in = () => q
  q.order = () => q
  q.range = () => q
  q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
    const result = table === 'guard_movement_reports' && state.selects.length === 1
      ? { data: state.main.data, error: state.main.error, status: 200 }
      : { data: [], error: null, status: 200 }
    return Promise.resolve(result).then(resolve, reject)
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => makeQuery(t) }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isSuperAdmin: false }), canEditSection: () => true }))
vi.mock('@/lib/detachments/coverage', () => ({ getCoverageForDetachments: async () => new Map() }))
vi.mock('@/lib/movements/resolve-user-names', () => ({ resolveUserNames: async () => new Map() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-12' }))
vi.mock('@/components/nav/GuardMovementTabBarLive', () => ({ default: () => null }))
vi.mock('@/components/movements/GuardMovementFilterControls', () => ({ default: () => null }))
vi.mock('@/components/admin/movements/BorrowedView', () => ({
  default: (props: Record<string, unknown>) => { state.captured = props; return null },
}))

import BorrowedPage from '../page'

type PageRow = { id: string; homeName: string; homeClosed?: { endDate: string | null } | null }
const mainRow = (id: string, home: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => ({
  id, guard_id: 'g-' + id, effective_date: '2026-11-01', expected_return: '2026-11-20', returned_at: null, notes: null, reviewer_notes: null,
  created_at: '2026-11-01T00:00:00Z', submitted_by: null, returned_by: null, prior_detachment_id: 'dh', borrowed_to_detachment_id: 'db',
  guard: { full_name: 'Guard ' + id, guard_code: 'C-' + id }, home, borrowing: { name: 'Borrow' }, ...extra,
})
const rows = () => (state.captured?.rows ?? []) as PageRow[]
async function renderPage() {
  const tree = await BorrowedPage({ searchParams: Promise.resolve({}) })
  const { renderToStaticMarkup } = await import('react-dom/server')
  return renderToStaticMarkup(tree)
}

beforeEach(() => {
  state.main = { data: [], error: null }
  state.selects = []
  state.captured = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('Borrowed page: homeClosed (B3)', () => {
  it('embeds the home store with status and end_date through the named FK (h26), no new column', async () => {
    await renderPage()
    expect(state.selects[0]).toMatch(/home:detachments!prior_detachment_id\(\s*name,\s*status,\s*end_date\s*\)/)
  })

  it('an open loan whose home store is terminated carries the closing day', async () => {
    state.main.data = [mainRow('l1', { name: 'Home', status: 'terminated', end_date: '2026-10-31' })]
    await renderPage()
    expect(rows()[0].homeClosed).toEqual({ endDate: '2026-10-31' })
  })

  it('a legacy undated termination still flags, with a null day', async () => {
    state.main.data = [mainRow('l1', { name: 'Home', status: 'terminated', end_date: null })]
    await renderPage()
    expect(rows()[0].homeClosed).toEqual({ endDate: null })
  })

  it('an open home store, a missing home embed, or a returned loan: no flag', async () => {
    state.main.data = [
      mainRow('open', { name: 'Home', status: 'operational', end_date: null }),
      mainRow('none', null),
      mainRow('ret', { name: 'Home', status: 'terminated', end_date: '2026-10-31' }, { returned_at: '2026-11-05T00:00:00Z' }),
    ]
    await renderPage()
    const byId = Object.fromEntries(rows().map((r) => [r.id, r.homeClosed ?? null]))
    expect(byId).toEqual({ open: null, none: null, ret: null })
  })
})
