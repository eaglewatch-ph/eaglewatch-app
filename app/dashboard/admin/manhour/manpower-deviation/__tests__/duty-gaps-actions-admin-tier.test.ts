import { beforeEach, describe, expect, it, vi } from 'vitest'

// The deviation actions decide "is an admin" with isAdminRole (admin | super_admin |
// department_manager): requireReviewer() (reviewer gate), the three audit-approve
// overrides, and recalcDeviations. A caller whose roles carry ONLY
// department_manager or super_admin (no injected legacy 'admin') must keep each
// ability; an SA / supervisor still reviews but cannot audit-override or recalc, and
// a guard cannot review at all.

let roles: string[] = []
let status = 'active'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionView: vi.fn(async () => ({ ok: true })),
}))

function makeClient() {
  let table = ''
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'update', 'upsert', 'eq', 'in', 'is', 'order', 'limit']) q[m] = () => q
  q.single = async () => ({ data: table === 'profiles' ? { roles, status } : { id: 'a' }, error: null })
  q.maybeSingle = async () => ({ data: { id: 'a' }, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [{ id: 'a', review_status: 'pending' }], error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) },
    from: (t: string) => { table = t; return q },
    rpc: async () => ({ data: [{ dtr_updated: 1, ext_updated: 2, und_updated: 3 }], error: null }),
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import {
  reviewExtension, auditApproveExtension, auditApproveUndertime, auditApproveUnmanned, recalcDeviations,
} from '../duty-gaps-actions'

const UUID = '11111111-1111-4111-8111-111111111111'
const TIER_ONLY = [
  ['department_manager only', ['department_manager']],
  ['super_admin only', ['super_admin']],
] as const

beforeEach(() => { roles = []; status = 'active' })

describe('requireReviewer — admin tier without the legacy admin role', () => {
  it.each(TIER_ONLY)('%s: may review', async (_n, r) => {
    roles = [...r]
    expect(await reviewExtension('a', 'approved', 'n')).toEqual({})
  })
  it('a guard is not authorised', async () => {
    roles = ['guard']
    expect(await reviewExtension('a', 'approved', 'n')).toEqual({ error: 'Not authorised' })
  })
})

describe('audit-approve overrides — admin tier without the legacy admin role', () => {
  const overrides: Array<[string, () => Promise<{ error?: string }>]> = [
    ['auditApproveExtension', () => auditApproveExtension('a', 'why')],
    ['auditApproveUndertime', () => auditApproveUndertime('a', 'why')],
    ['auditApproveUnmanned', () => auditApproveUnmanned('a', 'why')],
  ]
  describe.each(overrides)('%s', (_name, run) => {
    it.each(TIER_ONLY)('%s: may override', async (_n, r) => {
      roles = [...r]
      expect(await run()).toEqual({})
    })
    it('a supervisor reviews but cannot override', async () => {
      roles = ['supervisor']
      expect(await run()).toEqual({ error: 'Audit override requires admin role.' })
    })
  })
})

// R5-B1: the guard trigger refuses a reason with no letter or digit; the action must say so in words, not leak 'report_review_refused'
describe.each([
  ['auditApproveExtension', (r: string) => auditApproveExtension('a', r)],
  ['auditApproveUndertime', (r: string) => auditApproveUndertime('a', r)],
])('%s — a reason with no letter or digit', (_name, run) => {
  it.each([['a direction mark', String.fromCharCode(0x200e)], ['spaces', '   '], ['a Hangul filler', String.fromCharCode(0x3164)]])('%s: refused with the reason message', async (_n, reason) => {
    roles = ['super_admin']
    expect(await run(reason)).toEqual({ error: 'Audit reason is required.' })
  })
})

describe('recalcDeviations — admin tier without the legacy admin role', () => {
  it.each(TIER_ONLY)('%s: may recalc', async (_n, r) => {
    roles = [...r]
    expect(await recalcDeviations(UUID, '2026-01-01', '2026-01-02')).toEqual({ counts: { dtr: 1, ext: 2, und: 3 } })
  })
  it('a supervisor is refused', async () => {
    roles = ['supervisor']
    expect(await recalcDeviations(UUID, '2026-01-01', '2026-01-02')).toEqual({ error: 'Admin role required.' })
  })
})

// A deactivated / pending / rejected profile keeps its stored roles: every gate answers it exactly as it answers a role-less caller.
describe('an inactive admin-tier profile is refused like a role-less caller', () => {
  const gated: Array<[string, () => Promise<{ error?: string }>]> = [
    ['reviewExtension', () => reviewExtension('a', 'approved', 'n')],
    ['auditApproveExtension', () => auditApproveExtension('a', 'why')],
    ['auditApproveUndertime', () => auditApproveUndertime('a', 'why')],
    ['auditApproveUnmanned', () => auditApproveUnmanned('a', 'why')],
    ['recalcDeviations', () => recalcDeviations(UUID, '2026-01-01', '2026-01-02')],
  ]
  it.each(gated)('%s', async (_name, run) => {
    roles = []
    const roleLess = await run()
    expect(roleLess.error).toBeTruthy()
    for (const s of ['inactive', 'pending', 'rejected']) {
      for (const r of ['admin', 'super_admin', 'department_manager', 'supervisor', 'sa']) {
        roles = [r]; status = s
        expect(await run(), `${r} / ${s}`).toEqual(roleLess)
      }
    }
  })
})
