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
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    m.clientBuilt()
    return {
      from: (table: string) => {
        const b: Record<string, unknown> = {}
        for (const f of ['select', 'limit', 'gte', 'lte', 'in', 'or', 'ilike']) b[f] = () => b
        b.order = (...a: unknown[]) => { m.order(...a); return b }
        b.eq = (...a: unknown[]) => { m.eq(...a); return b }
        b.range = async () => ({ data: m.rows, count: m.rows.length })
        b.then = (resolve: (v: unknown) => unknown) => resolve(table === m.failTable
          ? { data: null, error: { message: 'synthetic db failure' } }
          : { data: table === 'employee_classification_changes' ? m.rows : [], error: null })
        return b
      },
    }
  },
}))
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

describe('a failed search lookup', () => {
  // Failure caught: the search first looks up matching ids; a lookup error read as "no match" shows an empty history
  // (or downloads an empty CSV with status 200) although records exist.
  it.each(['employees', 'detachments'])('the history loader throws instead of returning an empty history (%s lookup)', async (table) => {
    m.failTable = table
    const { loadReclassificationHistory } = await vi.importActual<typeof import('@/lib/employees/reclassification-history')>(
      '@/lib/employees/reclassification-history')
    await expect(loadReclassificationHistory({ q: 'Test' })).rejects.toThrow('Could not read the promotions history')
  })

  it.each(['employees', 'detachments'])('the CSV export answers 500 without the database message (%s lookup)', async (table) => {
    m.failTable = table
    const res = await GET({ nextUrl: new URL('http://x/api?q=Test') } as never)
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).toContain('Export failed:')
    expect(text).not.toContain('synthetic db failure')
  })
})

describe('a failed history read', () => {
  // Failure caught: the export answered with the raw database message.
  it('the CSV export answers 500 without the database message', async () => {
    m.failTable = 'employee_classification_changes'
    const res = await GET({ nextUrl: new URL('http://x/api') } as never)
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).toContain('Export failed:')
    expect(text).not.toContain('synthetic db failure')
  })
})

describe('the history pages', () => {
  // Failure caught: rows sharing a changed_at have no fixed order, so a row repeats on one page and vanishes from another (h17).
  it('the history read orders by a unique second column', async () => {
    const { loadReclassificationHistory } = await vi.importActual<typeof import('@/lib/employees/reclassification-history')>(
      '@/lib/employees/reclassification-history')
    await loadReclassificationHistory({})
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
    const { loadReclassificationHistory } = await vi.importActual<typeof import('@/lib/employees/reclassification-history')>(
      '@/lib/employees/reclassification-history')
    await expect(loadReclassificationHistory({})).rejects.toThrow('Could not read the promotions history')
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
