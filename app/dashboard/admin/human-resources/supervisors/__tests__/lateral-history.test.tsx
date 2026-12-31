import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

// History rows can now be direction 'lateral' (Supervisor <-> Security Assistant). Each consumer must filter on it and
// label it rather than rendering it as a demotion.

const m = vi.hoisted(() => ({
  eq: vi.fn(),
  order: vi.fn(),
  failTable: '',
  loader: vi.fn(),
  gate: vi.fn(async (): Promise<Response | null> => null),
  clientBuilt: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
  // What the `employees` / `detachments` tables hold, for a read that asks them for matching ids.
  tables: {} as Record<string, Array<Record<string, string>>>,
}))

vi.mock('server-only', () => ({}))
// The direction links read the URL, which needs an app router.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors',
  useSearchParams: () => new URLSearchParams('view=promotions'),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: m.gate }))
// Stands in for PostgREST. A table read honours .ilike() and .limit(). On the history read an aliased embed is null when
// its own ilike misses, an ilike on a display embed blanks that embed, and every .or() group must hold on a row.
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient() }))

function fakeClient() {
    m.clientBuilt()
    return {
      from: (table: string) => {
        let selected = ''
        let limit = Infinity
        const likes = new Map<string, string>()
        const ors: string[] = []
        const b: Record<string, unknown> = {}
        for (const f of ['gte', 'lte', 'in']) b[f] = () => b
        b.order = (...a: unknown[]) => { m.order(...a); return b }
        b.select = (columns: string) => { selected = columns; return b }
        b.limit = (n: number) => { limit = n; return b }
        b.ilike = (column: string, pattern: string) => { likes.set(column, pattern); return b }
        b.or = (expr: string) => { ors.push(expr); return b }
        b.eq = (...a: unknown[]) => { m.eq(...a); return b }
        const read = () => (table === 'employee_classification_changes'
          ? readHistory(selected, likes, ors)
          : (m.tables[table] ?? []).filter((r) => [...likes].every(([column, pattern]) => hits(r[column], pattern)))
        ).slice(0, limit)
        const answer = () => table === m.failTable
          ? { data: null, count: null, error: { message: 'synthetic db failure' } }
          : { data: read(), count: read().length, error: null }
        b.range = async () => answer()
        b.then = (resolve: (v: unknown) => unknown) => resolve(answer())
        return b
      },
    }
}

function hits(value: unknown, pattern: string | undefined) {
  return pattern === undefined || String(value ?? '').toLowerCase().includes(pattern.replace(/[%*]/g, '').toLowerCase())
}

function readHistory(selected: string, likes: Map<string, string>, ors: string[]) {
  const embedded = (row: Record<string, unknown>, key: string) => row[key] as Record<string, string> | null | undefined
  const aliasHolds = (row: Record<string, unknown>, alias: string, key: string, column: string) =>
    selected.includes(`${alias}:${key}!`) && !!embedded(row, key) && hits(embedded(row, key)![column], likes.get(`${alias}.${column}`))
  const armHolds = (row: Record<string, unknown>, arm: string): boolean => {
    const inList = /^(\w+)\.in\.\((.*)\)$/.exec(arm)
    if (inList) return inList[2].split(',').includes(String(row[inList[1]]))
    if (arm.startsWith('guard_code.ilike.')) return hits(row.guard_code, arm.slice('guard_code.ilike.'.length))
    if (arm === 'name_match.not.is.null') return aliasHolds(row, 'name_match', 'employees', 'full_name')
    if (arm === 'store_match.not.is.null') return aliasHolds(row, 'store_match', 'detachments', 'name')
    throw new Error(`the fake does not know this filter: ${arm}`)
  }
  const shown = (row: Record<string, unknown>, key: string, column: string) =>
    hits(embedded(row, key)?.[column], likes.get(`${key}.${column}`)) ? row[key] : null
  return m.rows
    .filter((row) => ors.every((expr) => (expr.match(/[^,(]+(\([^)]*\))?/g) ?? []).some((arm) => armHolds(row, arm))))
    .map((row) => ({ ...row, employees: shown(row, 'employees', 'full_name'), detachments: shown(row, 'detachments', 'name') }))
}

vi.mock('@/lib/employees/reclassification-history', () => ({ loadReclassificationHistory: m.loader }))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
vi.mock('../PromotionsFilterBar', () => ({ default: () => null }))
vi.mock('@/components/datetime/PhtDateTime', () => ({ PhtDateTime: () => null }))

import PromotionsTab from '../PromotionsTab'
import { GET } from '../export-promotions/route'

const lateralRow = {
  id: 'r1', employee_id: 'e1', full_name: 'Test Person', guard_code: 'G-1', from_type: 'supervisor', to_type: 'sa',
  direction: 'lateral', detachment_name: null, reason: 'reassigned', changed_at: '2026-11-10T00:00:00Z', changed_by_email: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  m.rows = []
  m.failTable = ''
  m.tables = {}
  m.gate.mockResolvedValue(null)
  m.loader.mockResolvedValue({ rows: [lateralRow], total: 1, pageSize: 50 })
})

describe('lateral history rows', () => {
  it('the Promotions tab offers a Role changes filter, forwards it, and labels a lateral row', async () => {
    const html = renderToStaticMarkup(await PromotionsTab({ page: 1, direction: 'lateral' }))
    expect(m.loader).toHaveBeenCalledWith(expect.objectContaining({ direction: 'lateral' }))
    expect(html).toContain('Role changes')
    expect(html).toContain('dir=lateral')
    expect(html).toContain('Role change')
    expect(html).not.toContain('>Demote<')
  })

  it('the CSV export filters on lateral and labels the row Role change', async () => {
    m.rows = [{
      id: 'r1', employee_id: 'e1', guard_code: 'G-1', from_type: 'supervisor', to_type: 'sa', direction: 'lateral',
      reason: 'x', changed_at: '2026-11-10T00:00:00Z', changed_by: null, employees: { full_name: 'Test Person' }, detachments: null,
    }]
    const res = await GET({ nextUrl: new URL('http://x/api?dir=lateral') } as never)
    expect(m.eq).toHaveBeenCalledWith('direction', 'lateral')
    const text = await res.text()
    expect(text).toContain('Role change')
    expect(text).not.toContain('Demote')
  })

  it('an unknown dir value adds no filter', async () => {
    await GET({ nextUrl: new URL('http://x/api?dir=bogus') } as never)
    expect(m.eq).not.toHaveBeenCalledWith('direction', expect.anything())
  })
})

describe('CSV export section gate', () => {
  // Failure caught: a route handler skips the HR section layout gate, so an admin cut off from Human Resources could
  // download the whole reclassification history (names, guard codes, reasons, who changed them) by URL.
  it('refuses a caller the HR section gate denies, before any database read', async () => {
    m.gate.mockResolvedValue(new Response('Forbidden', { status: 403 }))
    const res = await GET({ nextUrl: new URL('http://x/api') } as never)
    expect(res.status).toBe(403)
    expect(m.gate).toHaveBeenCalledWith('human-resources')
    expect(m.clientBuilt).not.toHaveBeenCalled()
  })

  it('exports for a caller the HR section gate admits', async () => {
    const res = await GET({ nextUrl: new URL('http://x/api') } as never)
    expect(res.status).toBe(200)
    expect(m.gate).toHaveBeenCalledWith('human-resources')
  })
})

const actualLoader = async () => (await vi.importActual<typeof import('@/lib/employees/reclassification-history')>(
  '@/lib/employees/reclassification-history')).loadReclassificationHistory

describe('a search matching more than 100 people or stores', () => {
  const numbers = Array.from({ length: 150 }, (_, i) => String(i + 1).padStart(3, '0'))
  const change = (id: string, employeeId: string, person: string, detachmentId: string, store: string) => ({
    id, employee_id: employeeId, detachment_id: detachmentId, guard_code: 'G-1', from_type: 'guard', to_type: 'supervisor',
    direction: 'promote', reason: 'x', changed_at: '2026-11-10T00:00:00Z', changed_by: null,
    employees: { full_name: person }, detachments: { name: store },
  })

  // Failure caught: the search first read at most 100 matching ids and filtered the history on those, so someone with
  // history who fell outside them was missing from the page and from Export CSV.
  it.each([
    ['person', change('r-wanted', 'e150', 'Test Match 150', 'd-a', 'North Gate')],
    ['store', change('r-wanted', 'e-holder', 'Synthetic Holder', 'd150', 'Match Store 150')],
    // Only the guard code matches: caught if the search stops looking at codes.
    ['guard code', { ...change('r-wanted', 'e-holder', 'Synthetic Holder', 'd-a', 'North Gate'), guard_code: 'MATCH-7' }],
  ])('returns the one record with history that matches by its %s', async (_kind, wanted) => {
    m.tables = {
      employees: numbers.map((n) => ({ id: `e${n}`, full_name: `Test Match ${n}` })),
      detachments: numbers.map((n) => ({ id: `d${n}`, name: `Match Store ${n}` })),
    }
    m.rows = [wanted, change('r-unrelated', 'e-other', 'Another Person', 'd-b', 'South Gate')]

    const load = await actualLoader()
    const { rows } = await load({ q: 'Match' })
    // The person and the store both show, whichever of the two matched.
    expect(rows.map((r) => [r.id, r.full_name, r.detachment_name]))
      .toEqual([['r-wanted', wanted.employees.full_name, wanted.detachments.name]])

    const text = await (await GET({ nextUrl: new URL('http://x/api?q=Match') } as never)).text()
    expect(text).toContain(wanted.employees.full_name)
    expect(text).toContain(wanted.detachments.name)
    expect(text).not.toContain('Another Person')
  })
})

describe('a failed search read', () => {
  // Failure caught: an error on the searched history read shown as an empty history (or an empty CSV with status 200),
  // or its database message downloaded to the browser.
  it('the history loader throws instead of returning an empty history', async () => {
    m.failTable = 'employee_classification_changes'
    const load = await actualLoader()
    await expect(load({ q: 'Test' })).rejects.toThrow('Could not read the promotions history')
  })

  it('the CSV export answers 500 without the database message', async () => {
    m.failTable = 'employee_classification_changes'
    const res = await GET({ nextUrl: new URL('http://x/api?q=Test') } as never)
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).toContain('Export failed:')
    expect(text).not.toContain('synthetic db failure')
  })
})

describe('the history pages', () => {
  // Failure caught: rows sharing a changed_at have no fixed order, so a row repeats on one page and vanishes from another (h17).
  it('the history read orders by a unique second column', async () => {
    const load = await actualLoader()
    await load({})
    expect(m.order.mock.calls).toEqual([['changed_at', { ascending: false }], ['id', { ascending: false }]])
  })
})

describe('a failed "Changed by" lookup', () => {
  const changed = {
    id: 'r1', employee_id: 'e1', guard_code: 'G-1', from_type: 'guard', to_type: 'supervisor', direction: 'promote',
    reason: null, changed_at: '2026-11-10T00:00:00Z', changed_by: 'u1', employees: { full_name: 'Test Person' }, detachments: null,
  }

  // Failure caught: the ignored error showed a dash, as if nobody were on record for the change.
  it('the history loader throws instead of showing nobody', async () => {
    m.rows = [changed]
    m.failTable = 'profiles'
    const load = await actualLoader()
    await expect(load({})).rejects.toThrow('Could not read the promotions history')
  })

  it('the CSV export answers 500 without the database message', async () => {
    m.rows = [changed]
    m.failTable = 'profiles'
    const res = await GET({ nextUrl: new URL('http://x/api') } as never)
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).toContain('Export failed:')
    expect(text).not.toContain('synthetic db failure')
  })
})
