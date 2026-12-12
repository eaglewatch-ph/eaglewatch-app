// Role-based response tests for the Critical Incident statistics server actions.
//
// The P1 of the 2026-09-14 design review was not a missing rule — the rule was
// written down, in lib/ci-stats/export.ts, and three of its consumers applied it.
// What was missing was any test that asked "what does a NON-ADMIN actually get
// back", so the two actions and the page could return the RPC's answer verbatim
// through a fully green gate suite for eleven days. This file asks that question
// at the boundary itself, once per role.
//
// The projection's own unit tests live in lib/ci-stats/viewer-projection.test.ts.
// These are deliberately the coarser, end-of-the-pipe assertions: they mock the
// RPC to return a LOUD delivery object and assert on the action's return value,
// so they stay red if the projection is removed from a call site even while the
// pure function keeps passing.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { FIXTURE } from '@/lib/ci-stats/__fixtures__/result'

const { requireSaSupervisorOrAdmin, getAdminAccess, createClient, buildCiRpcCtx } = vi.hoisted(() => ({
  requireSaSupervisorOrAdmin: vi.fn(),
  getAdminAccess: vi.fn(),
  createClient: vi.fn(),
  buildCiRpcCtx: vi.fn(),
}))
const gate = vi.hoisted(() => ({ canView: true }))
const { fetchCiStatsKeys, fetchCiStatsRowsPage, fetchCiStatsNow } = vi.hoisted(() => ({
  fetchCiStatsKeys: vi.fn(),
  fetchCiStatsRowsPage: vi.fn(),
  fetchCiStatsNow: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireSaSupervisorOrAdmin }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess, canViewSection: () => gate.canView }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/ci-stats/rpc-ctx', () => ({ buildCiRpcCtx }))
vi.mock('@/lib/ci-stats/query', () => ({ fetchCiStatsKeys, fetchCiStatsRowsPage, fetchCiStatsNow }))

import { getCiStatsAction, getCiStatsNowAction, getCiStatsRowsAction } from '../actions'

// Non-zero everywhere, so "absent" cannot be confused with the DB gate's zeros
// (20260911130000 already zeroes a non-admin's delivery.status buckets; these
// tests are about the fields it does NOT cover, and about key presence).
const DELIVERY = {
  status: { delivered: 58, sent: 2, delivery_delayed: 1, bounced: 4, complained: 1, failed: 3, no_record: 7 },
  resends: 9,
  awaiting: [{ id: 'i1', ref: 'CI-1', site: 'Ortigas', detachment_id: 'd1', resolved_at: '2026-08-20T01:00:00Z', days: 5 }],
  share_issued: 11, share_opened: 6, sites_without_recipient: 3,
}
const DATA_QUALITY = { ...FIXTURE.data_quality, no_delivery_record: 7, bounced_failed: 7, no_site: 2 }
const ROWS = [{ id: 'a', ref: 'CI-1', review_status: 'resolved', delivery_status: 'bounced', resent: true, site: 'Ortigas' }]
const SEARCH = 'from=2026-08-01&to=2026-08-31'

const asRole = (isAdmin: boolean) => {
  requireSaSupervisorOrAdmin.mockResolvedValue({ isAdmin, isSa: !isAdmin, userId: 'u1', employeeId: null })
  getAdminAccess.mockResolvedValue(isAdmin ? { isAdmin: true, isActive: true, roles: ['admin'] } : null)
}

beforeEach(() => {
  vi.clearAllMocks()
  gate.canView = true
  createClient.mockResolvedValue({})
  buildCiRpcCtx.mockResolvedValue({ mcdoClientId: null, targets: FIXTURE.meta.targets })
  fetchCiStatsKeys.mockResolvedValue({ kpis: FIXTURE.kpis, delivery: DELIVERY, data_quality: DATA_QUALITY })
  fetchCiStatsRowsPage.mockResolvedValue({ rows: ROWS, hasMore: false })
})

describe('getCiStatsAction — what each role receives', () => {
  it('an admin receives the delivery object and both counters', async () => {
    asRole(true)
    const res = await getCiStatsAction(SEARCH, ['kpis', 'delivery', 'data_quality'])
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.data.current.delivery?.status?.bounced).toBe(4)
    expect(res.data.current.delivery?.share_opened).toBe(6)
    expect(res.data.current.data_quality?.no_delivery_record).toBe(7)
  })

  it('a non-admin receives NONE of the admin-only delivery data', async () => {
    asRole(false)
    const res = await getCiStatsAction(SEARCH, ['kpis', 'delivery', 'data_quality'])
    if (!('ok' in res)) throw new Error(res.error)
    const d = res.data.current.delivery
    expect(d?.status).toBeUndefined()
    expect(d?.resends).toBeUndefined()
    expect(d?.share_issued).toBeUndefined()
    expect(d?.share_opened).toBeUndefined()
    expect(d?.sites_without_recipient).toBeUndefined()
    expect(res.data.current.data_quality?.no_delivery_record).toBeUndefined()
    expect(res.data.current.data_quality?.bounced_failed).toBeUndefined()
  })

  it("a non-admin's serialized payload contains no admin-only key at all", async () => {
    // The assertion that actually describes the defect: not "the card hides it"
    // but "the bytes are not in the response".
    asRole(false)
    const res = await getCiStatsAction(SEARCH, ['delivery', 'data_quality'])
    if (!('ok' in res)) throw new Error(res.error)
    const json = JSON.stringify(res.data)
    for (const k of ['share_issued', 'share_opened', 'resends', 'no_delivery_record', 'bounced_failed', 'delivered', 'complained']) {
      expect(json).not.toContain(k)
    }
  })

  it('a non-admin keeps delivery.awaiting and every non-delivery key', async () => {
    asRole(false)
    const res = await getCiStatsAction(SEARCH, ['kpis', 'delivery', 'data_quality'])
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.data.current.delivery?.awaiting).toEqual(DELIVERY.awaiting)
    expect(res.data.current.kpis?.total).toBe(FIXTURE.kpis.total)
    expect(res.data.current.data_quality?.no_site).toBe(2)
  })

  it('redacts the COMPARE window too, not just the current one', async () => {
    // cmp=1 makes `previous` a second, independently-projected payload — the
    // asymmetry a fix applied to `current` alone would leave behind.
    asRole(false)
    const res = await getCiStatsAction(`${SEARCH}&cmp=1`, ['kpis', 'delivery'])
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.data.previous).not.toBeNull()
    expect(res.data.previous?.delivery?.status).toBeUndefined()
    expect(JSON.stringify(res.data.previous)).not.toContain('share_opened')
  })
})

describe('getCiStatsRowsAction — what each role receives', () => {
  it('an admin receives delivery_status and resent', async () => {
    asRole(true)
    const res = await getCiStatsRowsAction(SEARCH, null)
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.rows[0].delivery_status).toBe('bounced')
    expect(res.rows[0].resent).toBe(true)
  })

  it('a non-admin receives neither, and keeps review_status', async () => {
    asRole(false)
    const res = await getCiStatsRowsAction(SEARCH, null)
    if (!('ok' in res)) throw new Error(res.error)
    expect('delivery_status' in res.rows[0]).toBe(false)
    expect('resent' in res.rows[0]).toBe(false)
    expect(res.rows[0].review_status).toBe('resolved')
    expect(JSON.stringify(res.rows)).not.toContain('bounced')
  })
})

describe('getCiStatsNowAction — the board crosses the boundary intact', () => {
  // The board's projection is an identity, so the assertion that matters here is
  // the opposite of the two suites above: NOTHING may go missing, for either
  // role. It goes through the projection for its brand — so that `tsc` refuses
  // an unprojected board and the guard counts `fetchCiStatsNow` like every other
  // fetch helper — and the day that changes, this is the test that says whose
  // numbers moved. Without it the identity is only a comment.
  const BOARD = {
    generated_at: '2026-09-16T01:00:00Z',
    targets: { resolve_days: 14, email_days: 2 },
    tiles: { open: 12, past_target: 3, past_30d: 5, oldest_days: 41, oldest_ref: 'CI-7', oldest_id: 'i7', median_age_days: 9, awaiting_email: 4, awaiting_past_target: 1, cctv_outstanding: 2, cctv_no_form: 1 },
    owners: [{ user_id: 'u1', name: 'A. Owner', open: 5, oldest_days: 41, past_target: 2 }],
    age_buckets: { lt7: 4, d7_14: 3, d14_30: 2, gt30: 3 },
    cases: [],
    awaiting: [],
  }
  beforeEach(() => { fetchCiStatsNow.mockResolvedValue(BOARD) })

  it('an admin receives the board unchanged', async () => {
    asRole(true)
    const res = await getCiStatsNowAction(SEARCH)
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.data).toEqual(BOARD)
  })

  it('a NON-admin receives the same board — the tiles are not delivery data', async () => {
    // The regression this guards: someone applies the delivery rule here
    // "for consistency" and every SA and supervisor silently loses their board.
    asRole(false)
    const res = await getCiStatsNowAction(SEARCH)
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.data).toEqual(BOARD)
    expect(res.data.tiles.open).toBe(12)
    expect(res.data.owners).toHaveLength(1)
  })
})

// The VIEW axis. An admin whose classification cannot view reports-sa is refused,
// except an admin who also holds the `sa` role (owner decision 2026-10-07, via
// passesSectionView) — CI Statistics is an SA page, authorized by the SA role.
describe('the reports-sa view gate on the three reading actions', () => {
  const calls = {
    summary: () => getCiStatsAction(SEARCH, ['kpis']),
    rows: () => getCiStatsRowsAction(SEARCH, null),
    board: () => getCiStatsNowAction(SEARCH),
  } as const
  beforeEach(() => { fetchCiStatsNow.mockResolvedValue({ tiles: { open: 1 }, owners: [] }) })
  for (const [name, call] of Object.entries(calls)) {
    it(`${name}: an admin with no view on reports-sa is refused`, async () => {
      gate.canView = false
      requireSaSupervisorOrAdmin.mockResolvedValue({ isAdmin: true, isSa: false, userId: 'u1', employeeId: null })
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
      expect(await call()).toEqual({ error: 'You do not have access to Security Assistant Reports.' })
    })
    it(`${name}: an sa + admin with no view on reports-sa is let through`, async () => {
      gate.canView = false
      requireSaSupervisorOrAdmin.mockResolvedValue({ isAdmin: true, isSa: true, userId: 'u1', employeeId: null })
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['sa', 'admin'] })
      expect(await call()).toHaveProperty('ok', true)
    })
  }
})
