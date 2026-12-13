// app/dashboard/reports/securityassistant/planet-sports/inspection/__tests__/submit-role-order.test.ts
// submitSAInspectionSP (sa_inspections_planet_sports_sp) with the REAL gateInspectionFiling: the role
// refusal (owner decision 2026-10-06) must win over the replay short-circuit and
// come before the rate limit — a supervisor who is not also an SA never gets a
// success redirect for a matching client_submission_id and never burns quota.
// (submit-grammar.test.ts mocks the gate, so it cannot see this ordering.)
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const calls: string[] = []
const revalidated: string[] = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn((p: string) => { revalidated.push(p) }) }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('@/lib/auth', () => ({
  requireUser: vi.fn(async () => ({ id: 'u1' })),
  requireSaOrAdmin: vi.fn(),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: vi.fn(async () => (s.employeeId === undefined ? 'sa1' : s.employeeId)),
  getAuthUser: vi.fn(async () => ({ id: 'u1' })),
}))
vi.mock('@/lib/auth-link', () => ({ aliasMatchOr: vi.fn() }))
vi.mock('@/lib/dar-scope', () => ({ requireSupervisorCoverageOrAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionView: vi.fn(),
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: {} })),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: {} })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ requireDisciplineEditor: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { calls.push('rate'); return { allowed: true } }),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
vi.mock('@/lib/supabase/idempotency', () => ({ isDuplicateClientSubmission: vi.fn(() => false) }))
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingFromForm: vi.fn(async () => {}),
  inspectionRef: (t: string, id: string) => `${t}:${id}`,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (tbl: string) => {
      if (tbl === 'profiles') {
        const result = { data: s.profile === undefined ? { roles: ['sa'], status: 'active' } : s.profile, error: s.profileError ?? null }
        return { select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }
      }
      if (tbl === 'clients' || tbl === 'detachments') {
        // the store check (own client, store belongs to it): not part of the ordering under test
        const q: Record<string, unknown> = {}
        q.eq = () => q; q.order = () => q; q.limit = () => q
        q.maybeSingle = async () => ({ data: { id: 'c-own', client_id: 'c-own', status: 'single_post' }, error: null })
        return { select: () => q }
      }
      return {
        select: () => { const q = { eq: () => q, maybeSingle: async () => { calls.push('probe'); return { data: s.existingRow ?? null } } }; return q },
        insert: () => { calls.push('insert'); return Promise.resolve({ error: null }) },
      }
    },
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
  }),
}))

import { submitSAInspectionSP } from '../actions'

const SUCCESS = { digest: expect.stringContaining('?flash=sa_insp_sp_ps_submitted') }
function fd() {
  const f = new FormData()
  f.set('detachment_id', 'd-own')   // a store is required on submit
  f.set('client_submission_id', 'c1')
  return f
}
beforeEach(() => {
  for (const key of Object.keys(s)) delete s[key]
  calls.length = 0; revalidated.length = 0
})

describe('submitSAInspectionSP (Planet Sports) — role refusal ordering (real gate)', () => {
  it.each([[['supervisor']], [['guard', 'supervisor']]])('%j + a matching replay: refused, NOT a success redirect', async (roles) => {
    s.profile = { roles, status: 'active' }; s.existingRow = { id: 'insp-1' }
    expect(await submitSAInspectionSP({}, fd())).toEqual({ error: 'Not allowed.' })
    expect(revalidated).toEqual([])
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it('a pure supervisor with a fresh submission: refused, rate limit NOT spent, nothing inserted', async () => {
    s.profile = { roles: ['supervisor'], status: 'active' }
    expect(await submitSAInspectionSP({}, fd())).toEqual({ error: 'Not allowed.' })
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it('a missing profile row (no error) is refused the same way', async () => {
    s.profile = null
    expect(await submitSAInspectionSP({}, fd())).toEqual({ error: 'Not allowed.' })
    expect(calls).not.toContain('rate')
  })

  it('a profile read ERROR is retryable (retryAfter), not a refusal — even with a replay on file; nothing spent or written', async () => {
    s.profileError = { message: 'db down' }; s.existingRow = { id: 'insp-1' }
    expect(await submitSAInspectionSP({}, fd())).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(revalidated).toEqual([])
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it.each([[['sa']], [['guard', 'supervisor', 'sa']], [['admin']]])('%j + a matching replay: still the success redirect, no rate-limit spend', async (roles) => {
    s.profile = { roles, status: 'active' }; s.existingRow = { id: 'insp-1' }
    await expect(submitSAInspectionSP({}, fd())).rejects.toMatchObject(SUCCESS)
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it('an SA with a fresh submission: rate limit, then insert, then the success redirect', async () => {
    s.profile = { roles: ['guard', 'supervisor', 'sa'], status: 'active' }
    await expect(submitSAInspectionSP({}, fd())).rejects.toMatchObject(SUCCESS)
    expect(calls.filter((c) => c !== 'probe')).toEqual(['rate', 'insert'])
  })

  it('an SA with no employee link still gets the link error AFTER the rate limit (unchanged order)', async () => {
    s.profile = { roles: ['sa'], status: 'active' }; s.employeeId = null
    expect(await submitSAInspectionSP({}, fd())).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' })
    expect(calls).toContain('rate')
    expect(calls).not.toContain('insert')
  })
})
