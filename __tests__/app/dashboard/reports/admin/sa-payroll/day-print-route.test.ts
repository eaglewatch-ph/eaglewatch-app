// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  access: { userId: 'u-admin' } as unknown,
  gateError: null as unknown,
  eqCalls: [] as [string, unknown][],
  fromTables: [] as string[],
  hasAdmin: true,
  dmc: null as Record<string, unknown> | null,
  dmcError: null as unknown,
  visits: { ok: true, byDay: new Map() } as unknown,
  stores: { ok: true, stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }] } as unknown,
  reviewers: { ok: true, byDate: new Map() } as unknown,
  loadVisits: vi.fn(),
  loadReviewers: vi.fn(),
  model: vi.fn(),
}))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ gateSaPayrollAdminPage: async () => { if (h.gateError) throw h.gateError; return h.access } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      h.fromTables.push(table)
      const eqs: [string, unknown][] = []
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.eq = (col: string, val: unknown) => { eqs.push([col, val]); h.eqCalls.push([col, val]); return b }
      // Honour the filter like PostgREST: the row comes back only when the route filtered by that row's own id.
      b.maybeSingle = async () => {
        const matches = h.dmc !== null && eqs.some(([c, v]) => c === 'id' && v === h.dmc!.id)
        return { data: matches ? h.dmc : null, error: h.dmcError, status: h.dmcError ? 500 : 200 }
      }
      return b
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => h.hasAdmin, createAdminClient: () => ({ admin: true }) }))
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: async (...a: unknown[]) => { h.loadVisits(...a); return h.visits } }))
vi.mock('@/lib/sa-payroll/assigned-stores', () => ({ loadAssignedStores: async () => h.stores }))
vi.mock('@/lib/sa-payroll/day-print-model', async (orig) => {
  const actual = await orig<typeof import('@/lib/sa-payroll/day-print-model')>()
  return { ...actual, buildDayPrintModel: (...a: Parameters<typeof actual.buildDayPrintModel>) => { h.model(...a); return actual.buildDayPrintModel(...a) } }
})
vi.mock('@/lib/sa-payroll/day-reviewers', () => ({ loadReviewerLines: async (...a: unknown[]) => { h.loadReviewers(...a); return h.reviewers } }))

import { GET } from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/print/route'

const ID = '11111111-1111-4111-8111-111111111111'
const DATE = '2026-11-03'
const params = (id = ID, date = DATE) => ({ params: Promise.resolve({ id, date }) })
const call = (id?: string, date?: string) => GET(new Request('http://x/print'), params(id, date))
const dmc = (over: Record<string, unknown> = {}) => ({
  id: ID, sa_id: 'sa-1', reviewer_id: 'u-approver', review_status: 'pending',
  employees: { full_name: 'Maria Cruz' }, payroll_periods: { start_date: '2026-11-01', end_date: '2026-11-15' }, ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  h.access = { userId: 'u-admin' }; h.gateError = null; h.eqCalls = []; h.fromTables = []; h.hasAdmin = true; h.dmc = dmc(); h.dmcError = null
  h.visits = { ok: true, byDay: new Map([[DATE, [{ source: 'sp_mcdo', id: 'v1', workDate: DATE, storeId: 'd1', storeName: 'McDo Alpha', guardName: 'G', arrivedAt: '2026-11-03T01:00:00.000Z', departedAt: null, travelMins: 5, spentMins: 20, checks: { travelPathSigned: true }, ratings: {}, findings: 'ok', label: null }]]]) }
  h.stores = { ok: true, stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }] }
  h.reviewers = { ok: true, byDate: new Map([[DATE, [{ userId: 'u-admin', name: 'Ana', at: '2026-11-04T01:00:00Z' }]]]) }
})

describe('day print route', () => {
  it('renders a real PDF for the day', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('content-disposition')).toContain(DATE)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-')
    expect(h.loadVisits).toHaveBeenCalledWith({ admin: true }, { saId: 'sa-1', periodStart: '2026-11-01', periodEnd: '2026-11-15' })
  })
  it('loads the DMC’s FULL period (like the day page and the tick fingerprint) and prints the requested day from it, so a legacy SP row submitted 32h+ later still lands on the form', async () => {
    const legacy = { source: 'sp_mcdo', id: 'legacy', workDate: DATE, storeId: 'd1', storeName: 'McDo Alpha', guardName: 'G', arrivedAt: null, departedAt: null, travelMins: null, spentMins: 45, checks: {}, ratings: {}, findings: null, label: null }
    // The loader dates a visit_date-null SP row by submitted_at minus time_spent_mins, so only a window reaching past the day finds it.
    h.loadVisits.mockImplementationOnce((_a: unknown, o: { periodStart: string; periodEnd: string }) => {
      h.visits = { ok: true, byDay: new Map(o.periodEnd > '2026-11-05' ? [[DATE, [legacy]], ['2026-11-04', [{ ...legacy, id: 'other-day', workDate: '2026-11-04' }]]] : []) }
    })
    await call()
    expect(h.model.mock.calls[0][0].visits.map((v: { id: string }) => v.id)).toEqual(['legacy'])
  })
  it('passes the approver to the reviewer lookup only for an approved DMC', async () => {
    await call()
    expect(h.loadReviewers.mock.calls[0][2]).toEqual({ approverId: null })
    h.dmc = dmc({ review_status: 'approved' })
    await call()
    expect(h.loadReviewers.mock.calls[1][2]).toEqual({ approverId: 'u-approver' })
  })
  it('refuses a caller the page gate refuses', async () => {
    h.access = null
    expect((await call()).status).toBe(403)
    expect(h.loadVisits).not.toHaveBeenCalled()
  })
  it('a gate redirect (signed-out / non-admin) is rethrown, not turned into a 500 page, and nothing is read', async () => {
    h.gateError = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    await expect(call()).rejects.toBe(h.gateError)
    expect(h.loadVisits).not.toHaveBeenCalled()
    expect(h.loadReviewers).not.toHaveBeenCalled()
    expect(h.fromTables).toEqual([])
  })
  it('503 when the service-role client is not configured, before any read', async () => {
    h.hasAdmin = false
    const res = await call()
    expect(res.status).toBe(503)
    expect(h.loadVisits).not.toHaveBeenCalled()
    expect(h.fromTables).toEqual([])
  })
  it('reads the DMC by the id in the URL', async () => {
    await call()
    expect(h.fromTables).toEqual(['sa_payroll_dmcs'])
    expect(h.eqCalls).toEqual([['id', ID]])
    // a different DMC id in the URL does not return this row
    expect((await call('22222222-2222-4222-8222-222222222222')).status).toBe(404)
  })
  it('a DMC read error is a 500 with a fixed message and a constant-message log, never the error text', async () => {
    h.dmcError = { code: '42501', message: 'secret detail' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await call()
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
    expect(h.loadVisits).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith('[sa-payroll] day print: DMC read failed', { recordId: ID, code: '42501', status: 500 })
    spy.mockRestore()
  })
  it('400 for a malformed id or date; 404 for a missing DMC or a day outside its period', async () => {
    expect((await call('nope')).status).toBe(400)
    expect((await call(ID, '2026-02-30')).status).toBe(400)
    h.dmc = null
    expect((await call()).status).toBe(404)
    h.dmc = dmc()
    expect((await call(ID, '2026-11-16')).status).toBe(404)
  })
  it('a failed visits or stores read is a 502, never a form missing rows', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.visits = { ok: false }
    expect((await call()).status).toBe(502)
    expect(spy).toHaveBeenCalledWith('[sa-payroll] day print: visits or assigned stores read failed', { recordId: ID, saId: 'sa-1' })
    spy.mockRestore()
    h.visits = { ok: true, byDay: new Map() }
    h.stores = { ok: false }
    expect((await call()).status).toBe(502)
  })
  it('a failed reviewer read still prints (the footer says the record is unavailable)', async () => {
    h.reviewers = { ok: false }
    expect((await call()).status).toBe(200)
  })
})
