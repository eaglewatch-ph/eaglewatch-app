import { describe, it, expect, vi, beforeEach } from 'vitest'
import { buildSaScopeOr } from '@/lib/uir/queue-filters'
import { scopeOrWithCovered } from '@/lib/uir/coverage-scope'

const requireSectionView = vi.hoisted(() => vi.fn())
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const createClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
const loadViewerCoverageWindows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows }))

import { GET } from '../route'

const GOOD = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
const ctx = { params: Promise.resolve({ guardId: GOOD }) }
const get = (qs = '', params = ctx) => GET(new Request(`http://x/export${qs}`), params)

const ops: Array<[string, ...unknown[]]> = []
let pages: unknown[][] = []
/** The answer of the `id, detachment_id` read: where the guard has UIRs. */
let sites: { data: unknown[] | null; error: unknown } = { data: [], error: null }
/** The answer of the duty-day view read (its calls stay out of `ops`, which records the guard_uirs reads). */
let duty: { data: unknown[] | null; error: unknown } = { data: [], error: null }
let dutyReads = 0
function stubClient() {
  const from = (table: string) => {
    if (table === 'v_uir_duty_day') {
      dutyReads++
      const v: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'order']) v[m] = () => v
      v.range = () => Promise.resolve({ ...duty, status: 200 })
      return v
    }
    let sitesRead = false
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'order', 'or', 'in', 'gte', 'lt']) b[m] = (...a: unknown[]) => { if (m === 'select' && a[0] === 'id, detachment_id') sitesRead = true; ops.push([m, ...a]); return b }
    b.range = (start: number, end: number) => { ops.push(['range', start, end]); return Promise.resolve({ ...(sitesRead ? sites : { data: pages.shift() ?? [], error: null }), status: 200 }) }
    return b
  }
  return { from }
}
const uir = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, uir_ref: `UIR-${n}`, incident_date: '2026-11-02T04:00:00+00:00',
  created_at: '2026-11-02T05:00:00+00:00', filed_at: '2026-11-02T05:00:00+00:00', review_status: 'approved', risk_category: 'low',
  incident_type: 'Trespassing', stores: null, detachments: { name: 'Det Alpha' }, ...over,
})
const admin = { isAdmin: true, headClientIds: [], ownStoreIds: [], ownDetachmentIds: [] }

beforeEach(() => {
  vi.clearAllMocks()
  ops.length = 0; pages = [[uir(1)]]; sites = { data: [], error: null }; duty = { data: [], error: null }; dutyReads = 0
  loadViewerCoverageWindows.mockResolvedValue({ ok: true, windows: [] })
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
    const sa = { isAdmin: false, userId: 'u1', detachmentIds: ['det-own'], headClientIds: ['c-head'], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'] }
    requireSaOrAdmin.mockResolvedValue(sa)
    await get()
    expect(ops.filter((o) => o[0] === 'or')).toEqual([['or', buildSaScopeOr(sa)]])
    ops.length = 0; pages = [[uir(1)]]
    requireSaOrAdmin.mockResolvedValue(admin)
    await get()
    expect(ops.some((o) => o[0] === 'or')).toBe(false)
  })
  // MUTATION: scope the file with buildSaScopeOr alone -> it omits the covered site's UIRs the page shows; put every covered
  // or every guard site in the filter -> it asks about sites with nothing to show, or ones the SA neither holds nor covers
  it('a covering SA\'s export asks about a covered site the guard has UIRs at (ALLOW) and about no other site (DENY)', async () => {
    const sa = { isAdmin: false, userId: 'u1', detachmentIds: ['det-own'], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'] }
    requireSaOrAdmin.mockResolvedValue(sa)
    const cover = (detachmentId: string) => ({ detachmentId, from: '2026-09-01', until: '2026-12-31' })
    loadViewerCoverageWindows.mockResolvedValue({ ok: true, windows: [cover('det-cov'), cover('det-cov-empty')] })
    sites = { data: [{ id: uir(1).id, detachment_id: 'det-cov' }, { id: uir(2).id, detachment_id: 'det-stranger' }], error: null }
    expect((await get()).status).toBe(200)
    expect(ops.filter((o) => o[0] === 'or')).toEqual([['or', scopeOrWithCovered(buildSaScopeOr(sa), ['det-cov'])]])
  })
  // MUTATION: build the file from the own scope when a read fails -> a CSV silently missing the covered sites' UIRs
  it.each(['coverage windows', 'guard sites'])('a failed %s read is a 500 retry message, never a partial CSV', async (which) => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, userId: 'u1', detachmentIds: [], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: [] })
    loadViewerCoverageWindows.mockResolvedValue(which === 'coverage windows'
      ? { ok: false }
      : { ok: true, windows: [{ detachmentId: 'det-cov', from: '2026-09-01', until: '2026-12-31' }] })
    if (which === 'guard sites') sites = { data: null, error: { code: '57014' } }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await get()
    expect(res.status).toBe(500)
    expect(res.headers.get('Content-Disposition')).toBeNull()
    expect(await res.text()).toBe("Couldn't build the export. Try again.")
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
  // 01:00 on 1 Dec in Manila, written after the night shift of 30 Nov.
  const nightId = uir(7).id
  const night = { uir_id: nightId, duty_date: '2026-11-30', incident_date: '2026-11-30T17:00:00+00:00' }
  // Failure: the November CSV leaves out the night-shift UIRs the calendar counts in November, and December's holds them
  it.each([
    ['2026-11', `and(incident_date.gte.2026-10-31T16:00:00.000Z,incident_date.lt.2026-11-30T16:00:00.000Z),id.in.(${nightId})`],
    ['2026-12', `and(incident_date.gte.2026-11-30T16:00:00.000Z,incident_date.lt.2026-12-31T16:00:00.000Z,id.not.in.(${nightId}))`],
  ])('uirMonth=%s filters a night-shift UIR by its duty month, on top of the SA scope', async (month, filter) => {
    const sa = { isAdmin: false, userId: 'u1', detachmentIds: ['det-own'], headClientIds: [], ownStoreIds: ['st-own'], ownDetachmentIds: ['det-own'] }
    requireSaOrAdmin.mockResolvedValue(sa)
    duty = { data: [night], error: null }
    expect((await get(`?uirMonth=${month}`)).status).toBe(200)
    expect(ops.filter((o) => o[0] === 'or')).toEqual([['or', buildSaScopeOr(sa)], ['or', filter]])
    expect(ops.some((o) => o[0] === 'gte' || o[0] === 'lt')).toBe(false)
  })
  // Failure: a month file silently missing the night-shift rows; or a view outage that also blocks the unfiltered download
  it('a failed duty-day read is a 500 retry message for a month export; without a month the view is not read', async () => {
    duty = { data: null, error: { code: '57014' } }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await get('?uirMonth=2026-11')
    expect(res.status).toBe(500)
    expect(res.headers.get('Content-Disposition')).toBeNull()
    expect(await res.text()).toBe("Couldn't build the export. Try again.")
    dutyReads = 0
    expect((await get()).status).toBe(200)
    expect(dutyReads).toBe(0)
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
