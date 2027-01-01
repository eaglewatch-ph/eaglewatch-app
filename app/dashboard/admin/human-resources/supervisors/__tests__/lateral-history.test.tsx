import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

// History rows can now be direction 'lateral' (Supervisor <-> Security Assistant). Each consumer must filter on it and
// label it rather than rendering it as a demotion.

const m = vi.hoisted(() => ({
  order: vi.fn(),
  failTable: '',
  gate: vi.fn(async (): Promise<Response | null> => null),
  clientBuilt: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
}))

vi.mock('server-only', () => ({}))
// The kind links read the URL, which needs an app router.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors',
  useSearchParams: () => new URLSearchParams('view=promotions'),
  unstable_rethrow: () => {},
}))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: m.gate }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    m.clientBuilt()
    return {
      from: (table: string) => {
        const b: Record<string, unknown> = {}
        const answer = () => table === m.failTable
          ? { data: null, error: { message: 'synthetic db failure' } }
          : { data: table === 'employee_classification_changes' ? m.rows : [], error: null }
        for (const f of ['select', 'eq', 'in']) b[f] = () => b
        b.order = (...a: unknown[]) => { m.order(table, ...a); return b }
        b.range = async () => answer()
        b.then = (resolve: (v: unknown) => unknown) => resolve(answer())
        return b
      },
    }
  },
}))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
vi.mock('../PromotionsFilterBar', () => ({ default: () => null }))
vi.mock('../actions', () => ({ addPromotionReason: vi.fn() }))

import PromotionsTab from '../PromotionsTab'
import { GET } from '../export-promotions/route'

const change = (id: string, over: Record<string, unknown> = {}) => ({
  id, employee_id: `e-${id}`, from_type: 'guard', to_type: 'supervisor', direction: 'promote', detachment_id: null, position: null,
  reason: 'x', reason_added_by: null, reason_added_at: null, changed_at: '2026-11-10T00:00:00Z', changed_by: null,
  employees: { full_name: 'Test Person', guard_code: 'G-1' }, detachments: null, ...over,
})
const lateral = change('r1', { from_type: 'supervisor', to_type: 'sa', direction: 'lateral' })
const csv = (query = '') => GET({ nextUrl: new URL(`http://x/api${query}`) } as never)

beforeEach(() => {
  vi.clearAllMocks()
  m.rows = []
  m.failTable = ''
  m.gate.mockResolvedValue(null)
})

describe('lateral history rows', () => {
  it('the tab offers the role-change filter and labels a lateral row', async () => {
    m.rows = [lateral]
    const html = renderToStaticMarkup(await PromotionsTab({ page: 1, kind: 'demotions_roles' }))
    expect(html).toContain('dir=demotions_roles')
    expect(html).toContain('Role change')
    expect(html).not.toContain('>Demoted<')
  })

  it('the CSV export filters by kind and labels the row Role change', async () => {
    m.rows = [lateral, change('r2', { employees: { full_name: 'Promoted Person', guard_code: 'G-2' } })]
    const text = await (await csv('?dir=demotions_roles')).text()
    expect(text).toContain('Role change')
    expect(text).not.toContain('Promoted Person')
    expect(text).not.toContain('Demoted')
  })

  it('an unknown dir value adds no filter', async () => {
    m.rows = [lateral, change('r2', { employees: { full_name: 'Promoted Person', guard_code: 'G-2' } })]
    const text = await (await csv('?dir=bogus')).text()
    expect(text).toContain('Promoted Person')
    expect(text).toContain('Role change')
  })
})

describe('CSV export section gate', () => {
  // Failure caught: a route handler skips the HR section layout gate, so an admin cut off from Human Resources could
  // download the whole reclassification history (names, guard codes, reasons, who changed them) by URL.
  it('refuses a caller the HR section gate denies, before any database read', async () => {
    m.gate.mockResolvedValue(new Response('Forbidden', { status: 403 }))
    const res = await csv()
    expect(res.status).toBe(403)
    expect(m.gate).toHaveBeenCalledWith('human-resources')
    expect(m.clientBuilt).not.toHaveBeenCalled()
  })

  it('exports for a caller the HR section gate admits', async () => {
    const res = await csv()
    expect(res.status).toBe(200)
    expect(m.gate).toHaveBeenCalledWith('human-resources')
  })
})

describe('a search', () => {
  // Failure caught: someone with history was missing from the page and from Export CSV when the search matched only one of these.
  it.each([
    ['person', { employees: { full_name: 'Match Person', guard_code: 'G-1' } }],
    ['store', { detachments: { name: 'Match Store' } }],
    ['guard code', { employees: { full_name: 'Synthetic Holder', guard_code: 'MATCH-7' } }],
  ])('returns the one record that matches by its %s', async (_kind, over) => {
    m.rows = [change('r-wanted', { ...over, reason: 'wanted' }), change('r-unrelated', { reason: 'unrelated' })]
    const text = await (await csv('?q=match')).text()
    expect(text).toContain('wanted')
    expect(text).not.toContain('unrelated')
  })
})

describe('a failed read', () => {
  // Failure caught: an empty CSV with status 200, or the database message downloaded to the browser. 'profiles' is the
  // "Changed by" lookup: an ignored error there showed a dash, as if nobody were on record.
  it.each(['employee_classification_changes', 'profiles'])('the CSV export answers 500 without the database message (%s)', async (table) => {
    m.rows = [change('r1', { changed_by: 'u1' })]
    m.failTable = table
    const res = await csv('?q=Test')
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).toContain('Export failed:')
    expect(text).not.toContain('synthetic db failure')
  })
})

describe('the history reads', () => {
  // Failure caught: rows with no fixed order, so a paged read repeats one and drops another (h17).
  it('page by a unique column', async () => {
    await csv()
    expect(m.order).toHaveBeenCalledWith('employee_classification_changes', 'id', { ascending: true })
  })
})
