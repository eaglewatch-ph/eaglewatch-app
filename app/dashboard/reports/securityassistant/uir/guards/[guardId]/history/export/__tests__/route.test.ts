import { describe, it, expect, vi, beforeEach } from 'vitest'
import { buildSaScopeOr } from '@/lib/uir/queue-filters'

const requireSectionView = vi.hoisted(() => vi.fn())
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const createClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))

import { GET } from '../route'

const GOOD = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
const ctx = { params: Promise.resolve({ guardId: GOOD }) }
const get = (qs = '', params = ctx) => GET(new Request(`http://x/export${qs}`), params)

const ops: Array<[string, ...unknown[]]> = []
let pages: unknown[][] = []
function stubClient() {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'or', 'in', 'gte', 'lt']) b[m] = (...a: unknown[]) => { ops.push([m, ...a]); return b }
  b.range = (from: number, to: number) => { ops.push(['range', from, to]); return Promise.resolve({ data: pages.shift() ?? [], error: null, status: 200 }) }
  return { from: () => b }
}
const uir = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, uir_ref: `UIR-${n}`, incident_date: '2026-11-02T04:00:00+00:00',
  created_at: '2026-11-02T05:00:00+00:00', filed_at: '2026-11-02T05:00:00+00:00', review_status: 'approved', risk_category: 'low',
  incident_type: 'Trespassing', stores: null, detachments: { name: 'Det Alpha' }, ...over,
})
const admin = { isAdmin: true, headClientIds: [], ownStoreIds: [], ownDetachmentIds: [] }

beforeEach(() => {
  vi.clearAllMocks()
  ops.length = 0; pages = [[uir(1)]]
  requireSectionView.mockResolvedValue({ ok: true, access: {} })
  requireSaOrAdmin.mockResolvedValue(admin)
  createClient.mockImplementation(async () => stubClient())
})

describe('guard UIR history export', () => {
  // MUTATION: drop either gate -> a viewer the page redirects away still downloads the guard's UIR list
  it('DENY: a viewer the section gate refuses, and a user who is neither SA nor admin, get 403 and no query runs', async () => {
    requireSectionView.mockResolvedValue({ ok: false, error: 'Your classification does not have access to this section' })
    expect((await get()).status).toBe(403)
    requireSectionView.mockResolvedValue({ ok: true, access: {} })
    requireSaOrAdmin.mockRejectedValue(new Error('Forbidden: SA or admin role required'))
    expect((await get()).status).toBe(403)
    expect(createClient).not.toHaveBeenCalled()
  })
  it('a malformed guard id is a 400 before any query', async () => {
    expect((await get('', { params: Promise.resolve({ guardId: "1' or 1=1" }) })).status).toBe(400)
    expect(createClient).not.toHaveBeenCalled()
  })
  // MUTATION: skip scopeHistoryQuery -> an SA's file holds UIRs of sites outside their assignments
  it('an SA export carries the SA scope filter; an admin export carries none', async () => {
    const sa = { isAdmin: false, headClientIds: ['c-head'], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'] }
    requireSaOrAdmin.mockResolvedValue(sa)
    await get()
    expect(ops.filter((o) => o[0] === 'or')).toEqual([['or', buildSaScopeOr(sa)]])
    ops.length = 0; pages = [[uir(1)]]
    requireSaOrAdmin.mockResolvedValue(admin)
    await get()
    expect(ops.some((o) => o[0] === 'or')).toBe(false)
  })
  it('applies the page\'s status, month and detachment filters, reads every page, and writes PHT dates as CSV', async () => {
    const det = '9a1b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b99'
    pages = [Array.from({ length: 1000 }, (_, i) => uir(i + 1)), [uir(1001, { uir_ref: '=1+1', detachments: null, stores: { name: 'Store, One' } })]]
    const res = await get(`?status=pending&uirMonth=2026-11&det=${det}&page=3`)
    expect(res.headers.get('Content-Disposition')).toContain('attachment')
    expect(ops).toContainEqual(['eq', 'review_status', 'pending'])
    expect(ops).toContainEqual(['gte', 'incident_date', '2026-10-31T16:00:00.000Z'])
    expect(ops).toContainEqual(['eq', 'detachment_id', det])
    expect(ops.filter((o) => o[0] === 'range')).toEqual([['range', 0, 999], ['range', 1000, 1999]])
    const lines = (await res.text()).split('\r\n')
    expect(lines).toHaveLength(1002)
    expect(lines[0]).toBe('Incident date (PHT),UIR ref,Incident type,Detachment,Risk,Status,Filed late,Filed at (PHT),Received at (PHT)')
    expect(lines[1]).toBe('2026-11-02,UIR-1,Trespassing,Det Alpha,low,approved,No,"Nov 2, 2026, 1:00 PM","Nov 2, 2026, 1:00 PM"')
    expect(lines[1001]).toContain("'=1+1,Trespassing,\"Store, One\"") // a formula cell is neutralised, a comma is quoted
  })
  it('?status=late keeps only the rows the Filed late chip would label', async () => {
    const lateRow = uir(2, { filed_at: '2026-11-09T04:00:00+00:00', created_at: '2026-11-09T04:00:00+00:00' })
    pages = [[uir(1), lateRow]]
    const lines = (await (await get('?status=late')).text()).split('\r\n')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('UIR-2')
    expect(lines[1]).toContain(',Yes,')
  })
})
