import { describe, expect, it, vi } from 'vitest'
import { resolveSaDeviationScope } from '../sa-scope'

// The SA/supervisor employee lookup applies the real alias filter + employee_type filter, like PostgREST would.
type Emp = { id: string; user_id: string; linked_user_ids: string[]; employee_type: string }
function fakeSupabase(employees: Emp[], error: unknown = null) {
  const seen: { or?: string; types?: string[] } = {}
  return {
    seen,
    from: (table: string) => {
      if (table !== 'employees') throw new Error(`unexpected table ${table}`)
      const chain: Record<string, unknown> = {}
      chain.select = () => chain
      chain.or = (e: string) => { seen.or = e; return chain }
      chain.in = (_c: string, v: string[]) => { seen.types = v; return chain }
      // Awaiting resolves every match (maybeSingle would error on >1 row, as PostgREST does).
      chain.then = (res: (v: unknown) => unknown) => {
        if (error) return Promise.resolve({ data: null, error }).then(res)
        const login = /user_id\.eq\.([^,]+)/.exec(seen.or ?? '')?.[1] ?? ''
        const rows = employees.filter((e) => (e.user_id === login || e.linked_user_ids.includes(login)) && (seen.types ?? []).includes(e.employee_type))
        return Promise.resolve({ data: rows.map((r) => ({ id: r.id, user_id: r.user_id })), error: null }).then(res)
      }
      return chain
    },
  }
}
const SA: Emp = { id: 'e1', user_id: 'u1', linked_user_ids: ['u1-linked'], employee_type: 'sa' }
const svMap = new Map([['e1', { detachment_ids: ['d1', 'd2'] }]])

describe('resolveSaDeviationScope', () => {
  it('the linked login gets the same employee and detachments as the primary login', async () => {
    const primary = await resolveSaDeviationScope(fakeSupabase([SA]), 'u1', svMap)
    const sb = fakeSupabase([SA])
    const linked = await resolveSaDeviationScope(sb, 'u1-linked', svMap)
    expect(primary).toEqual({ employeeId: 'e1', detachmentIds: ['d1', 'd2'] })
    expect(linked).toEqual(primary)
    expect(sb.seen.or).toBe('user_id.eq.u1-linked,linked_user_ids.cs.{u1-linked}')
  })
  it('a supervisor-type employee is accepted too', async () => {
    const r = await resolveSaDeviationScope(fakeSupabase([{ ...SA, employee_type: 'supervisor' }]), 'u1-linked', svMap)
    expect(r.employeeId).toBe('e1')
  })
  it('NO employee row: an EMPTY scope (an array, never null = unrestricted)', async () => {
    const r = await resolveSaDeviationScope(fakeSupabase([SA]), 'u-stranger', svMap)
    expect(r).toEqual({ employeeId: null, detachmentIds: [] })
  })
  it('uid is primary on E1 and an alias on E2: E1 wins; uid an alias on E1 and E2: empty scope', async () => {
    const e2: Emp = { id: 'e2', user_id: 'u2', linked_user_ids: ['u1'], employee_type: 'sa' }
    expect(await resolveSaDeviationScope(fakeSupabase([e2, SA]), 'u1', svMap)).toEqual({ employeeId: 'e1', detachmentIds: ['d1', 'd2'] })
    const a: Emp = { id: 'ea', user_id: 'ua', linked_user_ids: ['shared'], employee_type: 'sa' }
    const b: Emp = { id: 'eb', user_id: 'ub', linked_user_ids: ['shared'], employee_type: 'supervisor' }
    expect(await resolveSaDeviationScope(fakeSupabase([a, b]), 'shared', svMap)).toEqual({ employeeId: null, detachmentIds: [] })
  })
  it('an SA with an employee row but no assignments sees nothing', async () => {
    const r = await resolveSaDeviationScope(fakeSupabase([SA]), 'u1', new Map())
    expect(r).toEqual({ employeeId: 'e1', detachmentIds: [] })
  })
  it('an unreadable lookup fails closed (empty scope) and is logged', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await resolveSaDeviationScope(fakeSupabase([SA], { message: 'boom' }), 'u1', svMap)
    expect(r).toEqual({ employeeId: null, detachmentIds: [] })
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
