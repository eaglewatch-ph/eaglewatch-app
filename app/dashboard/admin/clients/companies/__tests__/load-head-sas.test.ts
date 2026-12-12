import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { loadHeadSasByClient, loadClientHeadSas } from '../load-head-sas'

type Res = { data: unknown; error: { message: string } | null }
function fakeSupabase(heads: Res, profiles: Res) {
  return {
    from: (t: string) => {
      const res = t === 'sa_client_heads' ? heads : profiles
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.eq = () => b
      b.in = () => Promise.resolve(res)
      b.then = (f: (r: Res) => unknown) => Promise.resolve(res).then(f)
      return b
    },
  }
}
const head = (client: string, emp: Record<string, unknown>) => ({
  client_id: client, employee_id: emp.id,
  employees: { full_name: 'X', employee_type: 'sa', status: 'on_duty', user_id: null, linked_user_ids: null, ...emp },
})

let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => warn.mockRestore())

describe('loadHeadSasByClient', () => {
  it('derives linked / usable / supervisor across the primary and alias logins', async () => {
    const sb = fakeSupabase(
      { error: null, data: [
        head('c1', { id: 'e1', full_name: 'Zed', user_id: 'u1', linked_user_ids: ['u2'] }),
        head('c1', { id: 'e2', full_name: 'Abe', user_id: 'u3' }),
        head('c1', { id: 'e3', full_name: 'Cy' }),
        head('c2', { id: 'e4', full_name: 'Di', user_id: 'u4' }),
      ] },
      { error: null, data: [
        { id: 'u1', roles: ['sa'], status: 'active' },
        { id: 'u2', roles: ['sa', 'supervisor'], status: 'active' },
        { id: 'u3', roles: ['sa'], status: 'inactive' },
        { id: 'u4', roles: ['sa'], status: 'active' },
      ] },
    )
    const out = (await loadHeadSasByClient(sb))!
    expect(out.c1.map((r) => r.fullName)).toEqual(['Abe', 'Cy', 'Zed'])
    const byId = Object.fromEntries(Object.values(out).flat().map((r) => [r.employeeId, r]))
    expect(byId.e1).toMatchObject({ linked: true, hasUsableLogin: true, hasSupervisorRole: true })
    expect(byId.e2).toMatchObject({ linked: true, hasUsableLogin: false, hasSupervisorRole: null })
    expect(byId.e3).toMatchObject({ linked: false, hasUsableLogin: false, hasSupervisorRole: null })
    expect(byId.e4).toMatchObject({ linked: true, hasUsableLogin: true, hasSupervisorRole: false })
  })

  it('reports UNAVAILABLE (null, never {}) and warns when the heads read errors', async () => {
    const out = await loadHeadSasByClient(fakeSupabase({ data: null, error: { message: 'boom' } }, { data: [], error: null }))
    expect(out).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('reports UNAVAILABLE when a grant comes back without its employee (Save would erase it)', async () => {
    const out = await loadHeadSasByClient(fakeSupabase(
      { error: null, data: [head('c1', { id: 'e1', full_name: 'Abe' }), { client_id: 'c1', employee_id: 'e9', employees: null }] },
      { data: [], error: null },
    ))
    expect(out).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('keeps the grant rows with login status UNKNOWN (and warns) when only the profiles read errors', async () => {
    const out = await loadHeadSasByClient(fakeSupabase(
      { error: null, data: [head('c1', { id: 'e1', full_name: 'Abe', user_id: 'u1' }), head('c1', { id: 'e2', full_name: 'Cy' })] },
      { data: null, error: { message: 'boom' } },
    ))
    expect(out).not.toBeNull()
    expect(out!.c1.map((r) => r.employeeId)).toEqual(['e1', 'e2'])
    for (const r of out!.c1) expect(r).toMatchObject({ unverified: 'unavailable', hasSupervisorRole: null })
    expect(warn).toHaveBeenCalled()
  })

  it('happy path rows carry no unverified marker', async () => {
    const out = await loadHeadSasByClient(fakeSupabase(
      { error: null, data: [head('c1', { id: 'e1', user_id: 'u1' })] },
      { error: null, data: [{ id: 'u1', roles: ['sa'], status: 'active' }] },
    ))
    expect(out!.c1[0].unverified).toBeUndefined()
  })

  it('no heads at all is {} (loaded, empty), distinct from unavailable', async () => {
    expect(await loadHeadSasByClient(fakeSupabase({ error: null, data: [] }, { error: null, data: [] }))).toEqual({})
  })

  it("loadClientHeadSas returns that client's rows, [] when none, and null when a read failed", async () => {
    const ok = fakeSupabase(
      { error: null, data: [head('c1', { id: 'e1', user_id: 'u1' })] },
      { error: null, data: [{ id: 'u1', roles: ['sa'], status: 'active' }] },
    )
    expect((await loadClientHeadSas(ok, 'c1'))?.map((r) => r.employeeId)).toEqual(['e1'])
    expect(await loadClientHeadSas(fakeSupabase({ error: null, data: [] }, { error: null, data: [] }), 'c1')).toEqual([])
    expect(await loadClientHeadSas(fakeSupabase({ data: null, error: { message: 'boom' } }, { data: [], error: null }), 'c1')).toBeNull()
  })
})
