// The DMC detail page shows the SAME re-check the approve action runs, before
// anyone clicks: "Approving is blocked" for changed / legacy / unavailable, no
// banner for a verified match or a DMC that is not pending-submitted. A re-check
// that cannot run is "unavailable" (a banner), never a clean page.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('next/link', () => ({ default: () => null }))

const access = {
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(),
}
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => ({ ok: true, ids: new Set(['someone-else']) })),
}))

let dmcRow: Record<string, unknown>
function query(overrides: Record<string, unknown> = {}): any {
  const proxy: any = new Proxy(function () {}, {
    get: (_t, p: string) => {
      if (p === 'then') return (res: (v: unknown) => void) => res({ data: [], error: null })
      if (p in overrides) return overrides[p]
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ from: () => query({ single: async () => ({ data: dmcRow }) }) })),
}))
let adminAvailable = true
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminAvailable), createAdminClient: vi.fn(() => ({})) }))
const buildSAPayrollGrid = vi.fn<(...a: unknown[]) => Promise<unknown>>()
vi.mock('@/lib/sa-payroll/grid-builder', () => ({ buildSAPayrollGrid: (...a: unknown[]) => buildSAPayrollGrid(...a) }))
vi.mock('@/lib/sa-payroll/coverup-reviews', () => ({ getCoverupReviews: vi.fn(async () => new Map()) }))

const verifyBeforeApprove = vi.fn()
vi.mock('@/lib/sa-payroll/approval-check', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/approval-check')>()),
  verifyBeforeApprove: (...a: unknown[]) => verifyBeforeApprove(...a),
}))

import DetailPage from '@/app/dashboard/reports/admin/sa-payroll/[id]/page'

/** First element in the tree whose props satisfy `pred`. */
function findEl(node: any, pred: (p: any) => boolean): any {
  if (node == null || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = findEl(n, pred); if (r) return r } return null }
  if (node.props && pred(node.props)) return node
  return node.props ? findEl(node.props.children, pred) : null
}
function text(node: any): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  return node.props ? text(node.props.children) : ''
}
const render = async () => text(await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) }))

beforeEach(() => {
  adminAvailable = true
  verifyBeforeApprove.mockReset()
  buildSAPayrollGrid.mockReset()
  buildSAPayrollGrid.mockResolvedValue({ ledger: { totals: {}, coverUps: [], dayOffs: [] }, dailyLedger: {} })
  dmcRow = {
    id: 'dmc-1', sa_id: 'sa-9', payroll_period_id: 'p1', review_status: 'pending', reviewer_notes: null,
    reviewed_at: null, submitted_at: '2026-05-16T00:00:00Z', employees: { full_name: 'SA' },
    payroll_periods: { period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-15' },
  }
})

describe('detail page "Approving is blocked" banner', () => {
  it('the banner is a role="alert" live region (peers: SubmitRefusalPanel, stats page)', async () => {
    verifyBeforeApprove.mockResolvedValue(new Map([['dmc-1', { kind: 'legacy' }]]))
    const tree = await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })
    const banner = findEl(tree, (p) => p.role === 'alert')
    expect(banner).not.toBeNull()
    expect(text(banner)).toContain('Approving is blocked.')
  })
  it('no role="alert" element when nothing is blocked', async () => {
    verifyBeforeApprove.mockResolvedValue(new Map([['dmc-1', { kind: 'match', fingerprint: 'f' }]]))
    const tree = await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })
    expect(findEl(tree, (p) => p.role === 'alert')).toBeNull()
  })
  it('changed → banner with old → new hours', async () => {
    verifyBeforeApprove.mockResolvedValue(new Map([['dmc-1', { kind: 'changed', storedHours: 86.5, currentHours: 91 }]]))
    const out = await render()
    expect(out).toContain('Approving is blocked.')
    expect(out).toContain('86.5h → 91.0h')
  })
  it('legacy → banner', async () => {
    verifyBeforeApprove.mockResolvedValue(new Map([['dmc-1', { kind: 'legacy' }]]))
    expect(await render()).toContain('Submitted before change-checking existed')
  })
  it('verified match → no banner', async () => {
    verifyBeforeApprove.mockResolvedValue(new Map([['dmc-1', { kind: 'match', fingerprint: 'f' }]]))
    expect(await render()).not.toContain('Approving is blocked')
  })
  it('re-check could not verify this DMC (seeded `unavailable` verdict) → "couldn\'t verify" banner, not clean', async () => {
    // verifyBeforeApprove seeds every requested id (pinned in approval-check.test),
    // so "nothing for this DMC" is spelled `unavailable`, never a missing entry.
    verifyBeforeApprove.mockResolvedValue(new Map([['dmc-1', { kind: 'unavailable' }]]))
    const out = await render()
    expect(out).toContain('Approving is blocked.')
    expect(out).toContain("Couldn't verify")
  })
  it('a verdict map that lacks this DMC fails closed → "couldn\'t verify" banner, never clean', async () => {
    verifyBeforeApprove.mockResolvedValue(new Map())
    const out = await render()
    expect(out).toContain('Approving is blocked.')
    expect(out).toContain("Couldn't verify")
  })
  it('no service role → "couldn\'t verify" banner without calling the re-check', async () => {
    adminAvailable = false
    const out = await render()
    expect(out).toContain("Couldn't verify")
    expect(verifyBeforeApprove).not.toHaveBeenCalled()
  })
  it('not pending (already decided) or never submitted → no re-check, no banner', async () => {
    dmcRow = { ...dmcRow, review_status: 'approved' }
    expect(await render()).not.toContain('Approving is blocked')
    dmcRow = { ...dmcRow, review_status: 'pending', submitted_at: null }
    expect(await render()).not.toContain('Approving is blocked')
    expect(verifyBeforeApprove).not.toHaveBeenCalled()
  })
  it('a re-check that REJECTS is "couldn\'t verify", never a crash or a clean page', async () => {
    verifyBeforeApprove.mockRejectedValue(new Error('boom'))
    const out = await render()
    expect(out).toContain('Approving is blocked.')
    expect(out).toContain("Couldn't verify")
  })
  it('the strict re-check overlaps the grid build (the grid starts while the re-check is still pending)', async () => {
    let gridStarted!: () => void
    const started = new Promise<void>((r) => { gridStarted = r })
    // The re-check only finishes once the grid has begun: a sequential page
    // (re-check awaited before the grid is started) can never get there.
    verifyBeforeApprove.mockImplementation(async () => {
      await started
      return new Map([['dmc-1', { kind: 'match', fingerprint: 'f' }]])
    })
    buildSAPayrollGrid.mockImplementation(async () => {
      gridStarted()
      return { ledger: { totals: {}, coverUps: [], dayOffs: [] }, dailyLedger: {} }
    })
    const timeout = new Promise<string>((r) => setTimeout(() => r('SEQUENTIAL'), 500))
    const out = await Promise.race([render(), timeout])
    expect(out).not.toBe('SEQUENTIAL')
    expect(out).not.toContain('Approving is blocked')
  })
})
