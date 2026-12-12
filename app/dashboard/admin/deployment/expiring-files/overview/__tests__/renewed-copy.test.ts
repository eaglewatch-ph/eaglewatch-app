import { beforeEach, describe, expect, it, vi } from 'vitest'

// Loader: events come from a faked fetchAllRows / .range(); the copy projection from a faked loadCopyStatusForGuards.
const h = vi.hoisted(() => ({
  events: [] as unknown[],
  count: 0,
  copyRows: [] as unknown[],
  copyThrows: false,
  copyCalls: [] as string[][],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'is', 'order']) q[m] = () => q
      q.range = async (a: number, b: number) => ({ data: h.events.slice(a, b + 1), count: h.count, error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async (build: () => unknown) => { build(); return h.events } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))
vi.mock('@/lib/doc201/copy-status', () => ({
  loadCopyStatusForGuards: async (_s: unknown, ids: string[]) => {
    h.copyCalls.push(ids)
    if (h.copyThrows) throw new Error('rpc down')
    return h.copyRows
  },
}))

import { loadRenewedPage } from '../queries'
import {
  parseRenewedCopy, parseRenewedSort, renewedCopyMatches, renewedCopyRank, sortAndSlice, defaultDirFor, type RenewedSortable,
} from '../renewed-sort'

const typeMap = new Map([['t-nbi', 'nbi_clearance' as const]])
const ev = (id: string, emp: string, name = id) => ({
  id, employee_id: emp, document_type_id: 't-nbi', kind: 'renewed', old_expiry: '2026-01-01', new_expiry: '2028-01-01',
  created_at: '2026-11-02T01:00:00Z', submission_id: null,
  employees: { full_name: name, guard_code: null, status: 'active', detachments: { name: 'Det' } },
})
const copy = (emp: string, over: Record<string, unknown> = {}) => ({
  employee_id: emp, doc_key: 'nbi_clearance', lane: 'current', lane_state: 'active', record_id: `r-${emp}`,
  soft_state: 'current', hard_receipt_id: 1, hard_received_on: '2026-11-01', possession: 'with_hr', deadline: 'none', due_date: null,
  ...over,
})

beforeEach(() => { h.events = []; h.count = 0; h.copyRows = []; h.copyThrows = false; h.copyCalls.length = 0 })

describe('renewed copy helpers', () => {
  it('parseRenewedCopy allowlists the three chips', () => {
    expect(parseRenewedCopy('hard_missing')).toBe('hard_missing')
    expect(parseRenewedCopy('both_missing')).toBeNull()
    expect(parseRenewedCopy(undefined)).toBeNull()
  })
  it('matches doc201_copy_filter_match: hard_missing = no receipt (even when promised), soft_missing = not current, overdue = deadline overdue', () => {
    const promised = copy('a', { hard_receipt_id: null, possession: 'with_guard', deadline: 'due' })
    expect(renewedCopyMatches(promised as never, 'hard_missing')).toBe(true)
    expect(renewedCopyMatches(promised as never, 'promise_overdue')).toBe(false)
    expect(renewedCopyMatches(copy('b') as never, 'hard_missing')).toBe(false)
    expect(renewedCopyMatches(copy('c', { soft_state: 'old' }) as never, 'soft_missing')).toBe(true)
    expect(renewedCopyMatches(copy('d', { deadline: 'overdue' }) as never, 'promise_overdue')).toBe(true)
  })
  it('rank puts overdue first, then missing, then held/promised, then received; soft breaks ties', () => {
    const r = (o: Record<string, unknown>) => renewedCopyRank(copy('x', o) as never)
    expect(r({ hard_receipt_id: null, possession: 'with_guard', deadline: 'overdue' })).toBeLessThan(r({ hard_receipt_id: null, possession: 'with_guard' }))
    expect(r({ hard_receipt_id: null, possession: 'with_guard' })).toBeLessThan(r({ hard_receipt_id: null, possession: 'with_supervisor' }))
    expect(r({ hard_receipt_id: null, possession: 'with_supervisor' })).toBeLessThan(r({}))
    expect(r({ soft_state: 'none' })).toBeLessThan(r({ soft_state: 'current' }))
  })
  it('copy sort starts worst-first and keeps rows with no projection row last in BOTH directions', () => {
    expect(defaultDirFor('copy')).toBe('asc')
    expect(parseRenewedSort('copy:desc')).toEqual({ key: 'copy', dir: 'desc' })
    const mk = (id: string, copyRank: number | null): RenewedSortable => ({
      id, guardName: id, detachmentName: null, docKey: 'nbi_clearance', oldExpiry: null, newExpiry: null, createdAt: '2026-11-02T01:00:00Z', copyRank,
    })
    const items = [mk('ok', 33), mk('none', null), mk('bad', 10)]
    expect(sortAndSlice(items, { key: 'copy', dir: 'asc' }, 1, 10).rows.map((r) => r.id)).toEqual(['bad', 'ok', 'none'])
    expect(sortAndSlice(items, { key: 'copy', dir: 'desc' }, 1, 10).rows.map((r) => r.id)).toEqual(['ok', 'bad', 'none'])
  })
})

describe('loadRenewedPage copy', () => {
  it('a chip reads the whole window, filters in TS and pages the filtered list with an exact total', async () => {
    h.events = ['a', 'b', 'c', 'd', 'e'].map((n) => ev(`ev-${n}`, `emp-${n}`))
    h.copyRows = [
      copy('emp-a', { hard_receipt_id: null, possession: 'with_guard' }),
      copy('emp-b'),
      copy('emp-c', { hard_receipt_id: null, possession: 'with_guard', deadline: 'overdue' }),
      copy('emp-d', { hard_receipt_id: null, possession: 'with_guard' }),
      // emp-e has no projection row: nothing is known, so no chip matches it
    ]
    const r = await loadRenewedPage({ windowDays: 14, page: 2, perPage: 2, typeMapArg: typeMap, copy: 'hard_missing' })
    expect(r.total).toBe(3)
    expect(r.page).toBe(2)
    expect(r.rows.map((x) => x.id)).toHaveLength(1)
    const all = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 10, typeMapArg: typeMap, copy: 'promise_overdue' })
    expect(all.rows.map((x) => x.employeeId)).toEqual(['emp-c'])
    expect(all.rows[0].copy?.deadline).toBe('overdue')
    expect(r.copyUnavailable).toBeUndefined()
  })

  it('sorting by copy orders worst first across the whole window', async () => {
    h.events = ['a', 'b', 'c'].map((n) => ev(`ev-${n}`, `emp-${n}`))
    h.copyRows = [copy('emp-a'), copy('emp-b', { hard_receipt_id: null, possession: 'with_guard', deadline: 'overdue' }), copy('emp-c', { hard_receipt_id: null, possession: 'with_guard' })]
    const r = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 10, typeMapArg: typeMap, sort: { key: 'copy', dir: 'asc' } })
    expect(r.rows.map((x) => x.employeeId)).toEqual(['emp-b', 'emp-c', 'emp-a'])
  })

  it('the fast date-sort path reads the projection only for the served page', async () => {
    h.events = [ev('ev-a', 'emp-a'), ev('ev-b', 'emp-b')]; h.count = 40
    h.copyRows = [copy('emp-a', { soft_state: 'old' })]
    const r = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 2, typeMapArg: typeMap })
    expect(h.copyCalls).toEqual([['emp-a', 'emp-b']])
    expect(r.rows[0].copy?.soft_state).toBe('old')
    expect(r.rows[1].copy).toBeNull() // no row = no information, not "missing"
  })

  it('a failed projection read hides the copy data, ignores the chip, flags copyUnavailable and logs a constant message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.events = [ev('ev-a', 'emp-a'), ev('ev-b', 'emp-b')]
    h.copyThrows = true
    const r = await loadRenewedPage({ windowDays: 14, page: 1, perPage: 10, typeMapArg: typeMap, copy: 'hard_missing' })
    expect(r.copyUnavailable).toBe(true)
    expect(r.total).toBe(2) // unfiltered, never an invented "no results"
    expect(r.rows.every((x) => x.copy === undefined)).toBe(true)
    expect(err).toHaveBeenCalledWith('[doc201] loadRenewedCopy', expect.objectContaining({ error: expect.any(Error) }))
    err.mockRestore()
  })
})
