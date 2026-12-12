import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ visible: [] as any[], own: [] as string[] }))
vi.mock('@/lib/dtr/dmc-scope', () => ({
  loadDmcScope: vi.fn(async () => ({ detachments: h.visible, visibleDetachments: h.visible })),
  narrowLoadedDmcScope: vi.fn(async (_s: unknown, scope: unknown) => ({ ...(scope as object), visibleDetachments: h.visible })),
  dmcTermFloor: () => '2026-10-01',
}))
vi.mock('@/lib/payroll/period-auto-close-run', () => ({ readPeriodAutoCloseEnabled: vi.fn(async () => ({ ok: false })), readGraceDaysDefault: vi.fn(async () => null) }))
vi.mock('@/lib/roles', () => ({ isAdminRole: (r: string[]) => r.includes('admin') }))

import { loadSaDmcList } from '../sa-dmc-list'

const S = (id: string, batch: string) => ({ id, name: id, batch_id: batch, status: 'operational', end_date: null })
const calls: Array<{ table: string; ops: string[] }> = []
function fake(periodsStatus = 'closed', docs: any[] = [], over: { clientFails?: boolean; start?: string; end?: string; docsStatus?: number; starts?: Array<{ id: string; start_date: string | null }>; closures?: any[] } = {}) {
  return {
    rpc: vi.fn(async () => ({ data: h.own, error: null })),
    from: (table: string) => {
      const rec = { table, ops: [] as string[] }
      calls.push(rec)
      const q: any = new Proxy({}, { get: (_t, op: string) => {
        if (op === 'then') return (res: (v: unknown) => unknown) => res({ error: null, ...(table === 'dmc_documents' && over.docsStatus !== undefined ? { status: over.docsStatus } : {}), data: table === 'dmc_documents' && over.docsStatus === 0 ? null : table === 'payroll_periods'
          ? [{ id: 'p1', batch_id: 'b1', period_code: 'P1', start_date: over.start ?? '2026-12-07', end_date: over.end ?? '2026-12-21', status: periodsStatus, dmc_submission_date: '2026-12-25' },
             { id: 'p2', batch_id: 'b2', period_code: 'P1', start_date: over.start ?? '2026-12-07', end_date: over.end ?? '2026-12-21', status: periodsStatus, dmc_submission_date: null }]
          : table === 'dmc_documents' ? docs : table === 'detachments' ? over.starts ?? [] : table === 'detachment_closures' ? over.closures ?? [] : [] })
        if (op === 'maybeSingle') return async () => (over.clientFails ? { data: null, error: { message: 'x' } } : { data: { id: 'c1' }, error: null })
        return (...a: unknown[]) => { rec.ops.push(`${op}:${a[0]}`); return q }
      } })
      return q
    },
  }
}
const ARGS = { userId: 'u', roles: ['sa', 'supervisor'], clientKey: 'mcdonalds' as const, saParam: null, periodStart: '2026-12-07', periodEnd: '2026-12-21', today: '2026-12-25' }

beforeEach(() => { calls.length = 0; h.visible = [S('d1', 'b1'), S('d2', 'b1'), S('d3', 'b2')]; h.own = ['d1', 'd2', 'd3'] })

describe('loadSaDmcList', () => {
  it('reads periods once per chunk of batch ids, not once per store (catches N+1 for a head SA with ~200 stores), filtered to the URL period', async () => {
    const r = await loadSaDmcList(fake(), ARGS)
    expect(r.ok && r.rows).toHaveLength(3)
    const pp = calls.filter((c) => c.table === 'payroll_periods')
    expect(pp).toHaveLength(1)
    expect(pp[0].ops).toEqual(expect.arrayContaining(['lte:start_date', 'gte:end_date']))
    const dd = calls.filter((c) => c.table === 'dmc_documents')
    expect(dd).toHaveLength(1)
    expect(dd[0].ops).toEqual(expect.arrayContaining(['lte:period_start', 'gte:period_end']))
  })
  it('a store the loader shows but the SQL ownership rule lacks (e.g. mirror-only) is absent', async () => {
    h.own = ['d1']
    const r = await loadSaDmcList(fake(), ARGS)
    expect(r.ok && r.rows.map((x) => x.detachmentId)).toEqual(['d1'])
  })
  it('a supervisor-only viewer gets no-access and nothing is read', async () => {
    const r = await loadSaDmcList(fake(), { ...ARGS, roles: ['supervisor'] })
    expect(r).toEqual({ ok: false, error: 'Not authorised' })
    expect(calls).toHaveLength(0)
  })
  it('the due date is null when the auto-close switch could not be read', async () => {
    const r = await loadSaDmcList(fake('open'), { ...ARGS, admin: { from: () => ({ select: async () => ({ data: [] }) }) } })
    expect(r.ok && r.rows.every((x) => x.dueDate === null && x.periodStatus === 'open')).toBe(true)
  })
  it('a closed period shows not_signed with its due date when the payroll doc has no signature, and when no doc is saved yet', async () => {
    const unsigned = { id: 'x1', detachment_id: 'd1', period_code: 'P1', period_type: 'payroll', client_id: 'c1', period_start: '2026-12-07', period_end: '2026-12-21', pdf_path: 'a.pdf', created_at: '2026-12-22T00:00:00Z', prepared_by_name: 'SA', signed_at: null }
    const r = await loadSaDmcList(fake('closed', [unsigned]), ARGS)
    const by = new Map((r.ok ? r.rows : []).map((x) => [x.detachmentId, x]))
    expect(by.get('d1')).toMatchObject({ signStatus: 'not_signed', signDue: '2026-12-25' })
    expect(by.get('d2')).toMatchObject({ signStatus: 'not_signed', signDue: '2026-12-25' })
    expect(by.get('d3')).toMatchObject({ signStatus: 'not_signed', signDue: null })
  })
  it('a closed period that started before the tracker launch has no sign status or due date (no false overdue for a period not owed)', async () => {
    const r = await loadSaDmcList(fake('closed', [], { start: '2026-11-22', end: '2026-12-06' }), { ...ARGS, periodStart: '2026-11-22', periodEnd: '2026-12-06' })
    expect(r.ok && r.rows.every((x) => x.periodStatus === 'closed' && x.signStatus === null && x.signDue === null)).toBe(true)
  })
  it('a copy signed for other dates than the period (end date moved, code kept) is not signed', async () => {
    const stale = { id: 'x1', detachment_id: 'd1', period_code: 'P1', period_type: 'payroll', client_id: 'c1', period_start: '2026-12-07', period_end: '2026-12-20', pdf_path: 'a.pdf', created_at: '2026-12-22T00:00:00Z', prepared_by_name: 'SA', signed_at: '2026-12-23T00:00:00Z' }
    const r = await loadSaDmcList(fake('closed', [stale]), ARGS)
    expect(r.ok && r.rows.find((x) => x.detachmentId === 'd1')?.signStatus).toBe('not_signed')
  })
  it('a documents read that returns status 0 with no data and no error fails the list instead of showing every store not signed', async () => {
    const r = await loadSaDmcList(fake('closed', [], { docsStatus: 0 }), ARGS)
    expect(r).toEqual({ ok: false, error: "Couldn't load your stores — try again." })
  })
  it('a store that starts after the period ended, or an active store closed throughout it, is not owed a signed copy (same rule as the admin tab)', async () => {
    const r = await loadSaDmcList(fake('closed', [], {
      starts: [{ id: 'd1', start_date: '2026-12-22' }, { id: 'd2', start_date: null }],
      closures: [{ id: 'k1', detachment_id: 'd2', closed_from: '2026-12-01', closed_to: '2026-12-21' }],
    }), ARGS)
    const by = new Map((r.ok ? r.rows : []).map((x) => [x.detachmentId, x]))
    expect(by.get('d1')).toMatchObject({ signStatus: null, signDue: null })
    expect(by.get('d2')).toMatchObject({ signStatus: null, signDue: null })
    expect(by.get('d3')).toMatchObject({ signStatus: 'not_signed' })
  })
  it('a failed client lookup fails the list instead of marking every signed store not signed', async () => {
    const signed = { id: 'x1', detachment_id: 'd1', period_code: 'P1', period_type: 'payroll', client_id: 'c1', period_start: '2026-12-07', period_end: '2026-12-21', pdf_path: 'a.pdf', created_at: '2026-12-22T00:00:00Z', prepared_by_name: 'SA', signed_at: '2026-12-23T00:00:00Z' }
    const r = await loadSaDmcList(fake('closed', [signed], { clientFails: true }), ARGS)
    expect(r).toEqual({ ok: false, error: "Couldn't load your stores — try again." })
  })
  it('a copy signed for another client is not signed', async () => {
    const other = { id: 'x1', detachment_id: 'd1', period_code: 'P1', period_type: 'payroll', client_id: 'c-other', period_start: '2026-12-07', period_end: '2026-12-21', pdf_path: 'a.pdf', created_at: '2026-12-22T00:00:00Z', prepared_by_name: 'SA', signed_at: '2026-12-23T00:00:00Z' }
    const r = await loadSaDmcList(fake('closed', [other]), ARGS)
    expect(r.ok && r.rows.find((x) => x.detachmentId === 'd1')?.signStatus).toBe('not_signed')
  })
  it('a signed payroll doc is signed; a signed billing doc alone is not; an open period has no sign status', async () => {
    const base = { id: 'x1', detachment_id: 'd1', period_code: 'P1', period_type: 'payroll', client_id: 'c1', period_start: '2026-12-07', period_end: '2026-12-21', pdf_path: 'a.pdf', created_at: '2026-12-22T00:00:00Z', prepared_by_name: 'SA' }
    const signed = await loadSaDmcList(fake('closed', [{ ...base, signed_at: '2026-12-23T00:00:00Z' }]), ARGS)
    expect(signed.ok && signed.rows.find((x) => x.detachmentId === 'd1')?.signStatus).toBe('signed')
    const billing = await loadSaDmcList(fake('closed', [{ ...base, id: 'x2', period_type: 'billing', signed_at: '2026-12-23T00:00:00Z' }]), ARGS)
    expect(billing.ok && billing.rows.find((x) => x.detachmentId === 'd1')?.signStatus).toBe('not_signed')
    const open = await loadSaDmcList(fake('open', [{ ...base, signed_at: null }]), ARGS)
    expect(open.ok && open.rows.every((x) => x.signStatus === null && x.signDue === null)).toBe(true)
  })
})
