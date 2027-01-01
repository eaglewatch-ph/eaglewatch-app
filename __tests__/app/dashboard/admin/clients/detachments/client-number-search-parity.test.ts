import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'

// Four loaders resolve the same `q`. Each must hand applyDetachmentFilters a client list WITH client_number, or
// q=53 finds fewer sites there than on the list. The fake APPLIES the filters each loader builds (eq/in/is/not/or),
// and projects `clients` rows to the selected columns, so a loader that forgets client_number really gets fewer rows.
// It also honours .order(), so each loader reads its client list in its own real order (final review B1-3).
// The sites are read with the server's client; the login's fake serves only their HEAD count and no recipient list.

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => fakeDb()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => fakeDb('server')) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({})), canViewSection: vi.fn(() => true) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ readPinnedDetachmentIds: vi.fn(async (): Promise<string[]> => []) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-20' }))

import { loadAllForExport } from '@/app/dashboard/admin/clients/detachments/export-loader'
import { resolveDetachmentRows } from '@/app/dashboard/admin/clients/detachments/bulk-resolve'
import { loadClientListForSearch, loadFilteredDetachmentRows } from '@/app/dashboard/admin/clients/detachments/list-loader'
import { loadFilteredDetachmentBase } from '@/app/dashboard/admin/clients/detachments/map/map-actions'
import { parseDetachmentFilter, parseDetachmentFilterFromParams } from '@/lib/detachments/filter'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'

type Row = Record<string, any>
const FIXTURE: Record<string, Row[]> = {
  clients: [
    { id: 'c53', name: 'Omega Healthcare', client_number: 53, logo_url: null, client_email_recipients: [] },
    { id: 'c131', name: 'Alveo Land Corp.', client_number: 131, logo_url: null, client_email_recipients: [] },
  ],
  detachments: [
    { id: 'd1', detachment_id: '1', name: 'Omega Ortigas', city: 'Pasig', area: 'NCR', status: 'operational', client_id: 'c53', parent_detachment_id: null, end_date: null, clients: { id: 'c53', name: 'Omega Healthcare', client_number: 53, client_groups: null } },
    { id: 'd2', detachment_id: '2', name: 'Omega Old Site', city: 'Makati', area: 'NCR', status: 'terminated', client_id: 'c53', parent_detachment_id: null, end_date: '2026-01-31', clients: { id: 'c53', name: 'Omega Healthcare', client_number: 53, client_groups: null } },
    { id: 'd3', detachment_id: '3', name: 'Alveo BGC', city: 'Taguig', area: 'NCR', status: 'operational', client_id: 'c131', parent_detachment_id: null, end_date: null, clients: { id: 'c131', name: 'Alveo Land Corp.', client_number: 131, client_groups: null } },
  ],
}
const selects: Record<string, string[]> = {}
function orPredicate(expr: string): (r: Row) => boolean {
  const parts = [...expr.matchAll(/(\w+)\.(ilike|eq|in|is)\.(\([^)]*\)|[^,]+)/g)].map(([, col, op, val]) => (r: Row) => {
    if (op === 'ilike') return String(r[col] ?? '').toLowerCase().includes(val.replace(/%/g, '').toLowerCase())
    if (op === 'in') return val.slice(1, -1).split(',').includes(String(r[col]))
    if (op === 'is') return val === 'null' ? r[col] == null : String(r[col]) === val
    return String(r[col]) === val
  })
  return (r) => parts.some((p) => p(r))
}
function fakeDb(kind: 'login' | 'server' = 'login') {
  return {
    from(table: string) {
      if (kind === 'server' && table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
      const filters: ((r: Row) => boolean)[] = []
      let cols = '*'
      let range: [number, number] | null = null
      let count = false
      let head = false
      const orderBy: [string, boolean][] = []
      const b: any = {
        select(c: string, opts?: { count?: string; head?: boolean }) {
          if (kind === 'login' && ((table === 'detachments' && !opts?.head) || c.includes('client_email_recipients'))) throw new Error(`unexpected read of ${table} on the login client`)
          cols = c; count = opts?.count === 'exact'; head = !!opts?.head; (selects[table] ??= []).push(c); return b
        },
        // A dotted column ("detachment_supervisors.position") filters the EMBEDDED rows of a left-join embed, never the
        // parent rows (map-actions.ts relies on that to keep sites with no commander). Parent filters only below.
        eq(c: string, v: unknown) { if (!c.includes('.')) filters.push((r) => r[c] === v); return b },
        neq(c: string, v: unknown) { filters.push((r) => r[c] !== v); return b },
        in(c: string, vs: unknown[]) { filters.push((r) => vs.includes(r[c])); return b },
        is(c: string, v: unknown) { filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return b },
        not(c: string, op: string, v: unknown) { if (op === 'is' && v === null) filters.push((r) => r[c] != null); else if (op === 'in') { const vs = String(v).slice(1, -1).split(','); filters.push((r) => !vs.includes(String(r[c]))) } return b },
        or(expr: string) { filters.push(orPredicate(expr)); return b },
        order(c: string, opts?: { ascending?: boolean }) { orderBy.push([c, opts?.ascending !== false]); return b },
        limit() { return b }, gte() { return b }, lte() { return b },
        range(from: number, to: number) { range = [from, to]; return b },
        then(ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) {
          let rows = (FIXTURE[table] ?? []).filter((r) => filters.every((f) => f(r)))
          if (orderBy.length > 0) {
            rows = [...rows].sort((x, y) => {
              for (const [c, asc] of orderBy) {
                const a = String(x[c] ?? ''), z = String(y[c] ?? '')
                if (a !== z) return (a < z ? -1 : 1) * (asc ? 1 : -1)
              }
              return 0
            })
          }
          if (range) rows = rows.slice(range[0], range[1] + 1)
          if (table === 'clients' && cols !== '*') {
            const keep = cols.split(',').map((x) => x.trim())
            rows = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => keep.includes(k))))
          }
          const total = rows.length
          return Promise.resolve({ data: head ? null : rows, error: null, count: count ? total : null }).then(ok, bad)
        },
      }
      return b
    },
    rpc: async () => ({ data: [], error: null }),
  }
}

beforeEach(() => { for (const k of Object.keys(selects)) delete selects[k] })

const sorted = (xs: string[]) => [...xs].sort()
const clientSelects = () => selects.clients ?? []

/** Each loader, normalised to the identity it returns, for a given q. */
const LOADERS: { name: string; run: (q: string) => Promise<string[]>; expected: string[] }[] = [
  {
    name: 'list',
    run: async (q) => {
      const db = fakeDb()
      const clientList = await loadClientListForSearch(db)
      // As DetachmentsContent does: the client list with the login's client, the rows with the server's.
      const rows = await loadFilteredDetachmentRows<{ id: string }>(fakeDb('server'), parseDetachmentFilterFromParams({ q }), { clientList, pinnedIds: [], qTokens: tokenizeDetachmentSearch(q) })
      return rows.map((r) => r.id)
    },
    expected: ['d1', 'd2'],
  },
  {
    name: 'bulk (select all matching)',
    run: async (q) => (await resolveDetachmentRows(fakeDb(), parseDetachmentFilter({ q }))).map((r) => r.id),
    expected: ['d1', 'd2'],
  },
  {
    // The export returns the human detachment_id, not the uuid.
    name: 'export',
    run: async (q) => (await loadAllForExport({ searchParams: { q } })).map((r) => r.detachment_id),
    expected: ['1', '2'],
  },
  {
    // The map keeps only active sites (operational / single_post), so d2 (terminated) is counted, not plotted.
    // d1 has no commander row: it staying here is the positive control that the embedded commander filter is
    // not treated as a parent filter.
    name: 'map',
    run: async (q) => (await loadFilteredDetachmentBase({ q })).filtered.map((r) => r.id),
    expected: ['d1'],
  },
]

describe('q=<Client ID> resolves the same sites in every loader', () => {
  for (const loader of LOADERS) {
    describe(loader.name, () => {
      it('selects client_number from clients', async () => {
        await loader.run('53')
        expect(clientSelects().length).toBeGreaterThan(0)
        for (const s of clientSelects()) expect(s).toContain('client_number')
      })
      it('q=53 finds the sites of Client ID 53 (and not another company)', async () => {
        expect(sorted(await loader.run('53'))).toEqual(loader.expected)
      })
      it('control: q=Omega finds the same sites by name', async () => {
        expect(sorted(await loader.run('Omega'))).toEqual(loader.expected)
      })
      it('q=053 (leading zero) finds the sites of Client ID 53', async () => {
        expect(sorted(await loader.run('053'))).toEqual(loader.expected)
      })
    })
  }

  // B1-1: 60 companies match "zeta" by name, more than the 50-company cap. The list reads its client list ordered by
  // name; export, bulk and the map read theirs by id. Ids here sort opposite to names, so a cut that followed the
  // caller's order would keep a different 50 companies on each surface.
  describe('more than 50 name matches, read in each loader\'s own order', () => {
    const code = (i: number) => String.fromCharCode(97 + Math.floor(i / 26)) + String.fromCharCode(97 + (i % 26))
    const extraClients = Array.from({ length: 60 }, (_, i) => ({ id: `cz${999 - i}`, name: `Zeta Holdings ${code(i)}`, client_number: null, logo_url: null, client_email_recipients: [] }))
    const extraSites = extraClients.map((c, i) => ({ id: `zd${i}`, detachment_id: `zd${i}`, name: `Branch ${code(i)}`, city: 'Cebu', area: 'VIS', status: 'operational', client_id: c.id, parent_detachment_id: null, end_date: null, clients: { id: c.id, name: c.name, client_number: null, client_groups: null } }))
    beforeAll(() => { FIXTURE.clients.push(...extraClients); FIXTURE.detachments.push(...extraSites) })
    afterAll(() => { FIXTURE.clients.splice(-60); FIXTURE.detachments.splice(-60) })
    it('every loader keeps the same 50 companies (the first 50 by name)', async () => {
      const expected = sorted(extraSites.slice(0, 50).map((d) => d.id))
      for (const loader of LOADERS) expect({ loader: loader.name, ids: sorted(await loader.run('zeta')) }).toEqual({ loader: loader.name, ids: expected })
    })
  })

  it('the map reports the terminated site it dropped', async () => {
    expect((await loadFilteredDetachmentBase({ q: '53' })).terminatedCount).toBe(1)
  })
})
