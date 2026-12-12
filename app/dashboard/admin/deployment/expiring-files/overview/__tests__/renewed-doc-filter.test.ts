import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { DOC201_RENEWAL_READ_KINDS } from '@/lib/doc201/renewal-events'

// Document chips on the Renewed card: the list, the app-side per-source counts, the action and the export all narrow to the chip's
// document_type_ids. LESC renewals are typed with the Security License type row (getDoc201EventTypeMap maps it to the lesc grid key).
const TYPES = [
  { id: 't-lic', key: 'security_license' }, { id: 't-nbi', key: 'nbi_clearance' }, { id: 't-pol', key: 'police_clearance' },
  { id: 't-brgy', key: 'barangay_clearance' }, { id: 't-med', key: 'medical_cert' }, { id: 't-xray', key: 'chest_xray' },
  { id: 't-neuro', key: 'neuro_psych' }, { id: 't-drug', key: 'drug_test' },
]

const h = vi.hoisted(() => ({
  calls: [] as { table: string; method: string; args: unknown[] }[],
  // head-count answers by source, picked from the kind / submission_id calls recorded on that builder
  counts: { hand: 7, import: 4, renewal: 2 } as Record<string, number>,
  countError: false,
  rpcCalls: [] as string[],
  access: { userId: 'u-1' } as { userId: string } | null,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (fn: string) => { h.rpcCalls.push(fn); return { data: [{ total: 12, by_hand: 5, by_import: 4, by_renewal: 3 }], error: null } },
    from: (table: string) => {
      const own: { method: string; args: unknown[] }[] = []
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'is', 'order']) {
        q[m] = (...args: unknown[]) => { own.push({ method: m, args }); h.calls.push({ table, method: m, args }); return q }
      }
      if (table === 'document_types') {
        q.then = (resolve: (v: unknown) => void) => resolve({ data: TYPES, error: null })
      } else {
        q.range = async () => ({ data: [], count: 0, error: null })
        // An awaited head-count builder: answer by the source its filters describe.
        q.then = (resolve: (v: unknown) => void) => {
          if (h.countError) return resolve({ count: null, error: { message: 'x' } })
          const has = (m: string, ...a: unknown[]) => own.some((c) => c.method === m && JSON.stringify(c.args) === JSON.stringify(a))
          const source = has('eq', 'kind', 'manual_edit') ? 'hand' : has('is', 'submission_id', null) ? 'import' : 'renewal'
          return resolve({ count: h.counts[source], error: null })
        }
      }
      return q
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => unknown) => { build(); return [] },
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, handler: (u: { id: string }, ...a: unknown[]) => unknown) =>
    (...a: unknown[]) => handler({ id: 'u-1' }, ...a),
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate' }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => h.access, canViewSection: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))

import { loadRenewedPage, loadRenewedSourceCounts } from '../queries'
import { exportRenewedRows } from '../renewed-export-actions'
import { loadRenewedPageAction } from '../renewed-actions'
import { parseRenewedDocView, renewedDocTypeIds } from '../renewed-sort'

const events = () => h.calls.filter((c) => c.table === 'employee_document_events')
const docIn = () => events().filter((c) => c.method === 'in' && c.args[0] === 'document_type_id').map((c) => c.args[1])

beforeEach(() => {
  h.calls.length = 0; h.rpcCalls.length = 0; h.countError = false; h.access = { userId: 'u-1' }
  h.counts = { hand: 7, import: 4, renewal: 2 }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('renewedDocTypeIds', () => {
  const map = new Map(TYPES.map((t) => [t.id, t.key === 'security_license' ? 'lesc' : t.key])) as Map<string, never>
  it('all docs does not narrow; each chip selects its documents\' type ids (LESC = the Security License type)', () => {
    expect(renewedDocTypeIds('all', map)).toBeNull()
    expect(renewedDocTypeIds('lesc', map)).toEqual(['t-lic'])
    expect(renewedDocTypeIds('clearances', map)).toEqual(['t-nbi', 't-pol', 't-brgy'])
    expect(renewedDocTypeIds('clinic', map)).toEqual(['t-med', 't-xray'])
    expect(renewedDocTypeIds('neuro', map)).toEqual(['t-neuro'])
    expect(renewedDocTypeIds('drug', map)).toEqual(['t-drug'])
  })
  it('a chip with no type row selects an empty list, not null', () => {
    expect(renewedDocTypeIds('lesc', new Map([['t-nbi', 'nbi_clearance']]) as never)).toEqual([])
  })
  it('parseRenewedDocView allowlists and defaults to all', () => {
    expect(parseRenewedDocView('clinic')).toBe('clinic')
    expect(parseRenewedDocView('drop;table')).toBe('all')
    expect(parseRenewedDocView(undefined)).toBe('all')
    expect(parseRenewedDocView(5)).toBe('all')
  })
})

describe('loadRenewedPage document chip', () => {
  it('no chip / All docs adds no document_type_id filter', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1 })
    await loadRenewedPage({ windowDays: 14, page: 1, docView: 'all' })
    expect(docIn()).toEqual([])
  })

  it('LESC narrows to the Security License type id', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1, docView: 'lesc' })
    expect(docIn()).toEqual([['t-lic']])
  })

  it('NBI, Police, Barangay narrows to the three clearance types, on the DB-sorted and the whole-window paths alike', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1, docView: 'clearances' })
    await loadRenewedPage({ windowDays: 14, page: 1, docView: 'clearances', sort: { key: 'guard', dir: 'asc' } })
    expect(docIn()).toEqual([['t-nbi', 't-pol', 't-brgy'], ['t-nbi', 't-pol', 't-brgy']])
  })

  it('keeps the other filters and the exact count with a chip on', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1, docView: 'drug', source: 'hand' })
    const ev = events()
    expect(ev.some((c) => c.method === 'eq' && c.args[0] === 'kind' && c.args[1] === 'manual_edit')).toBe(true)
    expect(ev.some((c) => c.method === 'eq' && c.args[0] === 'doc201_is_renewal')).toBe(true)
    expect(ev.find((c) => c.method === 'select')?.args[1]).toEqual({ count: 'exact' })
  })

  it('a chip whose documents have no type row is an empty list (never the unfiltered one)', async () => {
    const res = await loadRenewedPage({ windowDays: 14, page: 1, docView: 'lesc', typeMapArg: new Map([['t-nbi', 'nbi_clearance']]) })
    expect(res).toEqual({ rows: [], total: 0, page: 1 })
    expect(events()).toEqual([])
  })
})

describe('loadRenewedSourceCounts with a document chip', () => {
  it('All docs keeps the RPC (one read, no app-side counting)', async () => {
    await loadRenewedSourceCounts(14)
    await loadRenewedSourceCounts(14, { docView: 'all' })
    expect(h.rpcCalls).toEqual(['doc201_renewed_source_counts', 'doc201_renewed_source_counts'])
    expect(events()).toEqual([])
  })

  it('a chip counts in app code: three exact head counts with the RPC\'s predicates and the chip\'s type ids; total = the parts', async () => {
    const res = await loadRenewedSourceCounts(14, { docView: 'clinic' })
    expect(res).toEqual({ total: 13, hand: 7, import: 4, renewal: 2 })
    expect(h.rpcCalls).toEqual([])
    const selects = events().filter((c) => c.method === 'select')
    expect(selects).toHaveLength(3)
    for (const s of selects) expect(s.args).toEqual(['id, employees!employee_id!inner(status)', { count: 'exact', head: true }])
    expect(events().filter((c) => c.method === 'in' && c.args[0] === 'kind').map((c) => c.args[1])).toEqual([[...DOC201_RENEWAL_READ_KINDS], [...DOC201_RENEWAL_READ_KINDS], [...DOC201_RENEWAL_READ_KINDS]])
    expect(docIn()).toEqual([['t-med', 't-xray'], ['t-med', 't-xray'], ['t-med', 't-xray']])
    expect(events().filter((c) => c.method === 'eq' && c.args[0] === 'doc201_is_renewal')).toHaveLength(3)
    // Window start = the list's (Manila midnight 14 days before 2026-11-05 = 2026-10-22 00:00 PHT).
    expect(events().filter((c) => c.method === 'gte').map((c) => c.args)).toEqual(Array(3).fill(['created_at', '2026-10-21T16:00:00.000Z']))
    expect(events().filter((c) => c.method === 'not' && c.args[0] === 'employees.status').map((c) => c.args[2])).toEqual(
      Array(3).fill(`(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),
    )
    // Source mapping: hand = manual_edit; import = renewed + no submission; renewal = renewed + a submission.
    expect(events().some((c) => c.method === 'eq' && c.args[0] === 'kind' && c.args[1] === 'manual_edit')).toBe(true)
    expect(events().some((c) => c.method === 'is' && c.args[0] === 'submission_id')).toBe(true)
    expect(events().some((c) => c.method === 'not' && c.args[0] === 'submission_id')).toBe(true)
  })

  it('returns null (hide the breakdown) when a count read fails, and zeros for a chip with no type row', async () => {
    h.countError = true
    expect(await loadRenewedSourceCounts(14, { docView: 'drug' })).toBeNull()
    h.countError = false
    expect(await loadRenewedSourceCounts(14, { docView: 'lesc', typeMapArg: new Map([['t-nbi', 'nbi_clearance']]) })).toEqual({ total: 0, hand: 0, import: 0, renewal: 0 })
  })
})

describe('loadRenewedPageAction document chip', () => {
  it('passes a valid chip to the list and the app-side counts; an unknown value is All (RPC counts)', async () => {
    const res = await loadRenewedPageAction(14, 1, null, 10, 'renewed:desc', true, null, 'neuro')
    expect(docIn()).toContainEqual(['t-neuro'])
    expect(res).toMatchObject({ ok: true, counts: { total: 13, hand: 7, import: 4, renewal: 2 } })
    h.calls.length = 0
    await loadRenewedPageAction(14, 1, null, 10, 'renewed:desc', true, null, 'bogus')
    expect(docIn()).toEqual([])
    expect(h.rpcCalls).toContain('doc201_renewed_source_counts')
  })
})

describe('exportRenewedRows document chip', () => {
  it('narrows the export to the chip\'s type ids, and an unknown chip is All', async () => {
    await exportRenewedRows(14, null, 'renewed:desc', null, 'lesc')
    expect(docIn()).toEqual([['t-lic']])
    h.calls.length = 0
    await exportRenewedRows(14, null, 'renewed:desc', null, 'nope')
    await exportRenewedRows(14, null, 'renewed:desc')
    expect(docIn()).toEqual([])
  })
})
