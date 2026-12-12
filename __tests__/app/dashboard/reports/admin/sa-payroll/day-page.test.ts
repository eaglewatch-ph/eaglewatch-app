// The SA payroll DAY page: bar mode / state / next-day rules, with the strict ledger as the ONLY pay source.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('next/link', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
// The page must not use the NON-strict grid at all: any import fails this file.
vi.mock('@/lib/sa-payroll/grid-builder', () => { throw new Error('the day page must not use the non-strict grid') })

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; managerClassifications: string[]; restrictions: Set<string>
}
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(), ...o,
})
let access: Access
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))

let dmcRow: Record<string, unknown>
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => {
      const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: dmcRow, error: null }) }
      return q
    },
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => ({})) }))

import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'

// One 60-minute duty on 2026-05-02 plus a 30-minute mcdo and a 30-minute admin activity that day.
const S = {
  duties: [{ startAt: '2026-05-02T00:00:00+00:00', endAt: '2026-05-02T01:00:00+00:00', workDate: '2026-05-02', shift: 'DS', durationMins: 60, regularMins: 60, otMins: 0, activeMins: 30, idleMins: 0, idleGaps: [], coverupOverlapMins: 0, flags: [] }],
  openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [],
  activities: [
    { bucket: 'mcdo', kind: 'inspection_sp', startAt: '2026-05-02T00:10:00.000Z', endAt: '2026-05-02T00:40:00.000Z', mins: 30, offDuty: false },
    { bucket: 'admin', kind: 'other_activity', startAt: '2026-05-02T00:40:00.000Z', endAt: '2026-05-02T01:10:00.000Z', mins: 30, offDuty: false },
  ],
  totals: {},
} as unknown as LedgerSummary
const EMPTY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary

const VISIT: DayVisit = {
  source: 'sp_mcdo', id: 'v1', workDate: '2026-05-02', storeId: 's1', storeName: 'Store A', guardName: 'G', arrivedAt: '2026-05-02T00:10:00.000Z',
  departedAt: '2026-05-02T00:40:00.000Z', travelMins: 5, spentMins: 30, checks: {}, ratings: {}, findings: null, label: null,
}
let byDay: Map<string, DayVisit[]>
const visitsFor = (date: string) => byDay.get(date) ?? []

let strictImpl: () => Promise<{ summary: LedgerSummary; fingerprint: string }>
const loadStrict = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({ loadSaPayrollLedgerStrict: loadStrict }))
const loadVisits = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: loadVisits }))
const loadReviews = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({ loadDayReviewsForDmc: loadReviews }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({ loadReviewerNames: vi.fn(async () => ({ 'user-2': 'Ana' })) }))

import SaPayrollDayPage from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/page'

function find(node: any, pred: (p: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
  if (node.props && pred(node.props)) return node
  return node.props ? find(node.props.children, pred) : null
}
async function page(date = '2026-05-01') {
  const tree = await SaPayrollDayPage({ params: Promise.resolve({ id: 'dmc-1', date }) })
  return {
    bar: find(tree, (p) => 'mode' in p && 'dmcId' in p)?.props,
    sections: find(tree, (p) => 'pay' in p && 'slice' in p && 'visits' in p)?.props,
    extras: find(tree, (p) => 'saId' in p && 'workDate' in p && 'canManage' in p)?.props,
  }
}
const review = (over: Record<string, unknown>) => ({
  dmcId: 'dmc-1', workDate: '2026-05-02', reviewedBy: 'user-1', reviewedAt: '2026-05-02T06:00:00.000Z',
  dayFingerprint: 'x', dayFingerprintVersion: DAY_FINGERPRINT_VERSION, ...over,
})

let errSpy: ReturnType<typeof vi.spyOn>
describe('SA payroll day page', () => {
  beforeEach(() => {
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    access = mk({}); own = { ok: true, ids: new Set(['emp-1']) }
    dmcRow = {
      id: 'dmc-1', sa_id: 'emp-2', review_status: 'pending', submitted_at: '2026-05-16T00:00:00Z', employees: { full_name: 'SA' },
      payroll_periods: { period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-03' },
    }
    byDay = new Map([['2026-05-02', [VISIT]]])
    loadStrict.mockReset(); loadVisits.mockReset(); loadReviews.mockReset()
    strictImpl = async () => ({ summary: S, fingerprint: 'fp' })
    loadStrict.mockImplementation(() => strictImpl())
    loadVisits.mockImplementation(async () => ({ ok: true, byDay }))
    loadReviews.mockResolvedValue([])
  })

  it('(a) a date outside the period or malformed is a 404', async () => {
    await expect(page('2026-06-01')).rejects.toThrow('NEXT_NOT_FOUND')
    await expect(page('garbage')).rejects.toThrow('NEXT_NOT_FOUND')
  })
  it('(b) admin with edit on another SA\'s pending DMC: active, nothing ticked, page fingerprint passed to the bar', async () => {
    const { bar } = await page()
    expect(bar).toMatchObject({ mode: 'active', state: 'none', expectedSourceFingerprint: 'fp', dmcId: 'dmc-1', date: '2026-05-01' })
  })
  it('R1-B1: the bar gets the day fingerprint of exactly what this render showed (this day, its visits)', async () => {
    expect((await page('2026-05-02')).bar.expectedDayFingerprint).toBe(fingerprintDay(S, [VISIT], '2026-05-02'))
    expect((await page('2026-05-01')).bar.expectedDayFingerprint).toBe(fingerprintDay(S, [], '2026-05-01'))
  })
  it('R1-B1: no rendered day fingerprint when a source failed (the tick is disabled anyway)', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    expect((await page('2026-05-02')).bar.expectedDayFingerprint).toBeNull()
    loadVisits.mockResolvedValue({ ok: true, byDay })
    strictImpl = async () => { throw new Error('boom') }
    expect((await page('2026-05-02')).bar.expectedDayFingerprint).toBeNull()
  })
  it('pay numbers come from the strict summary (dailyTotalsFromSummary); an empty day is zeros, not null', async () => {
    expect((await page('2026-05-02')).sections.pay).toEqual({ workedMins: 60, mcdo: 30, operation: 0, admin: 30 })
    expect((await page('2026-05-01')).sections.pay).toEqual({ workedMins: 0, mcdo: 0, operation: 0, admin: 0 })
  })
  it('the strict ledger and the visits are read with the SERVICE-ROLE client', async () => {
    await page()
    expect(loadStrict).toHaveBeenCalledWith({}, { saId: 'emp-2', periodStart: '2026-05-01', periodEnd: '2026-05-03' })
    expect(loadVisits).toHaveBeenCalledWith({}, { saId: 'emp-2', periodStart: '2026-05-01', periodEnd: '2026-05-03' })
  })
  it('Task 16: the planned-vs-actual panel (DayExtras) is mounted once with the SA, the route date, THIS day\'s visits and the review-bar condition', async () => {
    expect((await page('2026-05-02')).extras).toEqual({ dmcId: 'dmc-1', saId: 'emp-2', workDate: '2026-05-02', visits: [VISIT], canManage: true, pending: true })
    expect((await page('2026-05-01')).extras.visits).toEqual([])
  })
  it('Task 16: DayExtras gets visits null when loading them failed, canManage false for an own / read-only viewer, pending false for a decided DMC', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    expect((await page('2026-05-02')).extras).toMatchObject({ visits: null, canManage: true, pending: true })
    loadVisits.mockResolvedValue({ ok: true, byDay })
    own = { ok: true, ids: new Set(['emp-2']) }
    expect((await page()).extras.canManage).toBe(false)
    own = { ok: true, ids: new Set(['emp-1']) }
    access = mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
    expect((await page()).extras.canManage).toBe(false)
    access = mk({})
    dmcRow = { ...dmcRow, review_status: 'approved' }
    expect((await page()).extras).toMatchObject({ canManage: true, pending: false })
  })
  it('(c) the admin\'s OWN DMC: no bar', async () => {
    own = { ok: true, ids: new Set(['emp-2']) }
    expect((await page()).bar.mode).toBe('hidden')
  })
  it('(c2) own-record lookup failed: no bar (fail closed)', async () => {
    own = { ok: false }
    expect((await page()).bar.mode).toBe('hidden')
  })
  it('(d) read-only admin: no bar', async () => {
    access = mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
    expect((await page()).bar.mode).toBe('hidden')
  })
  it('a non-pending, non-approved DMC (draft / denied): no bar', async () => {
    dmcRow = { ...dmcRow, submitted_at: null }
    expect((await page()).bar.mode).toBe('hidden')
    dmcRow = { ...dmcRow, submitted_at: '2026-05-16T00:00:00Z', review_status: 'denied' }
    expect((await page()).bar.mode).toBe('hidden')
  })
  it('(e) an approved DMC is read-only', async () => {
    dmcRow = { ...dmcRow, review_status: 'approved' }
    expect((await page()).bar.mode).toBe('readonly')
  })
  it('(f) visits { ok: false } disables ticking and names the visits', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    const { bar, sections } = await page()
    expect(bar.mode).toBe('disabled')
    expect(bar.disabledReason).toBe("Couldn't load visits for this day")
    expect(sections.visits).toBeNull()
  })
  it('(f) a throwing earlier-reviews read disables ticking', async () => {
    loadReviews.mockRejectedValue(new Error('boom'))
    const { bar } = await page()
    expect(bar.mode).toBe('disabled')
    expect(bar.disabledReason).toBe("Couldn't load earlier reviews for this day")
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll] day page: day reviews unavailable', { id: 'dmc-1', error: expect.any(Error) })
  })
  it('(f) a throwing strict ledger disables ticking; slice and pay are null (no number beside a disabled bar)', async () => {
    strictImpl = async () => { throw new Error('boom') }
    const { bar, sections } = await page()
    expect(bar).toMatchObject({ mode: 'disabled', expectedSourceFingerprint: null })
    expect(bar.disabledReason).toBe("Couldn't load the payroll for this day")
    // the degrade is logged: constant message + allowlisted id + the Error object, never exception text
    expect(errSpy).toHaveBeenCalledWith('[sa-payroll] day page: strict ledger unavailable', { id: 'dmc-1', error: expect.any(Error) })
    expect(sections.slice).toBeNull()
    expect(sections.pay).toBeNull()
  })
  it('several failures: one "Couldn\'t load <section> for this day" line per failed section', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    strictImpl = async () => { throw new Error('boom') }
    const { bar } = await page()
    expect(bar.disabledReason).toBe("Couldn't load the payroll for this day\nCouldn't load visits for this day")
  })
  it('a source failed but I had ticked this day: the tick time still reaches the disabled bar', async () => {
    loadVisits.mockResolvedValue({ ok: false })
    loadReviews.mockResolvedValue([review({})])
    const { bar } = await page('2026-05-02')
    expect(bar).toMatchObject({ mode: 'disabled', state: 'none', myReviewedAt: '2026-05-02T06:00:00.000Z' })
  })
  it('(g) my CURRENT tick on the 2nd is skipped by "next unreviewed day" from the 1st', async () => {
    loadReviews.mockResolvedValue([review({ dayFingerprint: fingerprintDay(S, visitsFor('2026-05-02'), '2026-05-02') })])
    const { bar } = await page('2026-05-01')
    expect(bar.nextHref).toBe('/dashboard/reports/admin/sa-payroll/dmc-1/day/2026-05-03')
  })
  it('(g2) the same tick hashed over an EMPTY summary is stale: the stale day is NOT skipped', async () => {
    loadReviews.mockResolvedValue([review({ dayFingerprint: fingerprintDay(EMPTY, [], '2026-05-02') })])
    const { bar } = await page('2026-05-01')
    expect(bar.nextHref).toBe('/dashboard/reports/admin/sa-payroll/dmc-1/day/2026-05-02')
    expect((await page('2026-05-02')).bar.state).toBe('stale')
  })
  it('(g3) a current tick on THIS day shows state current with my time', async () => {
    loadReviews.mockResolvedValue([review({ dayFingerprint: fingerprintDay(S, visitsFor('2026-05-02'), '2026-05-02') })])
    const { bar } = await page('2026-05-02')
    expect(bar).toMatchObject({ state: 'current', myReviewedAt: '2026-05-02T06:00:00.000Z' })
  })
  it('(h) another admin\'s tick on this day is listed by name and never changes my state', async () => {
    loadReviews.mockResolvedValue([review({ reviewedBy: 'user-2', dayFingerprint: fingerprintDay(S, visitsFor('2026-05-02'), '2026-05-02') })])
    const { bar } = await page('2026-05-02')
    expect(bar.others).toEqual([{ name: 'Ana', reviewedAt: '2026-05-02T06:00:00.000Z' }])
    expect(bar.state).toBe('none')
  })
  it('Review Focus: the day list is the DMC\'s real period (13-day February half), not a fixed 15/16', async () => {
    dmcRow = { ...dmcRow, payroll_periods: { period_code: 'P2', start_date: '2026-02-16', end_date: '2026-02-28' } }
    expect((await page('2026-02-28')).bar.mode).toBe('active')
    await expect(page('2026-03-01')).rejects.toThrow('NEXT_NOT_FOUND')
    await expect(page('2026-02-15')).rejects.toThrow('NEXT_NOT_FOUND')
  })
})
