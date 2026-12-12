import { describe, it, expect, vi, beforeEach } from 'vitest'

const tables = vi.hoisted(() => new Map<string, { id: string; email?: string | null; roles?: string[]; status?: string }[]>())
const forceError = vi.hoisted(() => new Map<string, string>())

function fakeFrom(table: string) {
  const filters: ((r: any) => boolean)[] = [] // eslint-disable-line @typescript-eslint/no-explicit-any
  const rows = () => tables.get(table) ?? []
  const apply = () => rows().filter((r) => filters.every((f) => f(r)))
  const chain = {
    select: () => chain,
    eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return chain },
    or: (expr: string) => {
      // Mimics profileFilterFor's `roles.cs.{role}` shape closely enough for these tests.
      const roleMatches = [...expr.matchAll(/roles\.cs\.\{([^}]+)\}/g)].map((m) => m[1])
      filters.push((r) => roleMatches.some((role) => (r.roles ?? []).includes(role)))
      return chain
    },
    is: () => chain,
    lte: () => chain,
    gte: () => chain,
    in: (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return chain },
    then: (resolve: (r: { data: unknown; error: unknown }) => void) => {
      const forced = forceError.get(table)
      if (forced) { forceError.delete(table); resolve({ data: null, error: { message: forced } }); return }
      resolve({ data: apply(), error: null })
    },
  }
  return chain
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: fakeFrom }) }))

import { resolveAudience, resolveAudienceStrict } from '../resolve-audience'
import { planAudience } from '../audience'

beforeEach(() => {
  tables.clear()
  forceError.clear()
  tables.set('profiles', [{ id: 'u1', email: 'a@x.test', roles: ['super_admin'], status: 'active' }])
})

describe('resolveAudienceStrict', () => {
  it('resolves a role-based plan to deduped, lower-cased emails', async () => {
    const plan = planAudience([{ t: 'owner' }])
    expect(await resolveAudienceStrict(plan)).toEqual({ emails: ['a@x.test'] })
  })
  it('a role-based query error returns {error}, never an empty array', async () => {
    forceError.set('profiles', 'db down')
    const plan = planAudience([{ t: 'owner' }])
    const res = await resolveAudienceStrict(plan)
    expect('error' in res).toBe(true)
  })
  it('a genuinely empty (but successfully resolved) audience returns {emails: []}', async () => {
    tables.set('profiles', [])
    const plan = planAudience([{ t: 'owner' }])
    expect(await resolveAudienceStrict(plan)).toEqual({ emails: [] })
  })
  it('external_emails fold in even with no role/contextual targets', async () => {
    const plan = planAudience([{ t: 'external_emails', emails: ['Ext@X.test'] }])
    tables.set('profiles', [])
    expect(await resolveAudienceStrict(plan)).toEqual({ emails: ['ext@x.test'] })
  })
})

// #2322: resolveAudience (the dispatch path) must make a failed audience read visible, not read as "nobody matched".
describe('resolveAudience: failed reads are visible', () => {
  const rolePlan = () => planAudience([{ t: 'owner' }])
  const ctxPlan = () => planAudience([{ t: 'filing_supervisor' }])
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.mocked(console.error).mockClear() })

  it('role read fails + strict: throws (a stamping caller must not read it as an empty audience)', async () => {
    forceError.set('profiles', 'db down')
    await expect(resolveAudience(rolePlan(), {}, true)).rejects.toThrow('recipient lookup failed')
  })
  it('role read fails + not strict: still resolves to the smaller audience, but the failure is logged (it used to vanish)', async () => {
    forceError.set('profiles', 'db down')
    expect(await resolveAudience(rolePlan(), {})).toEqual([])
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('role-based profile lookup failed'), expect.anything())
  })
  it('contextual read fails + strict: throws; not strict: drops the unverified ids (today)', async () => {
    forceError.set('profiles', 'db down')
    await expect(resolveAudience(ctxPlan(), { filingSupervisorId: 'u1' }, true)).rejects.toThrow('recipient lookup failed')
    forceError.set('profiles', 'db down')
    expect(await resolveAudience(ctxPlan(), { filingSupervisorId: 'u1' })).toEqual([])
  })
  it('both reads succeed with zero matches: [] with no error logged (today)', async () => {
    tables.set('profiles', [])
    expect(await resolveAudience(rolePlan(), {}, true)).toEqual([])
    expect(await resolveAudience(ctxPlan(), { filingSupervisorId: 'u1' }, true)).toEqual([])
    expect(console.error).not.toHaveBeenCalled()
  })
})

// #2318: the detachment-supervisor read must report its own failure, not shrink the audience.
describe('detachment_supervisor audience: failed supervisor read', () => {
  const supPlan = () => planAudience([{ t: 'detachment_supervisor' }])
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.mocked(console.error).mockClear() })

  it.each(['detachment_supervisors', 'dar_supervisor_coverage'])('strict resolveAudience throws when the %s read fails', async (table) => {
    forceError.set(table, 'db down')
    await expect(resolveAudience(supPlan(), { detachmentId: 'd1' }, true)).rejects.toThrow('detachment supervisor lookup failed')
  })
  it('non-strict resolveAudience resolves without them (no throw) and logs the failure', async () => {
    forceError.set('detachment_supervisors', 'db down')
    expect(await resolveAudience(supPlan(), { detachmentId: 'd1' })).toEqual([])
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('supervisor lookup failed'), expect.anything())
  })
  it('resolveAudienceStrict returns {error} for it, not an empty email list', async () => {
    forceError.set('dar_supervisor_coverage', 'db down')
    const res = await resolveAudienceStrict(supPlan(), { detachmentId: 'd1' })
    expect('error' in res).toBe(true)
  })
})
