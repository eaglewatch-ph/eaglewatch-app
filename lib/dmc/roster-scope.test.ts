import { describe, expect, it, vi } from 'vitest'
// No request scope in a unit test; head scope is covered in roster-scope-head.test.ts and dtr-scope-actionable.test.ts.
vi.mock('@/lib/sa-scope/head', () => ({ getHeadClientIds: vi.fn(async () => []), loadHeadDetachmentIds: vi.fn(async () => []) }))
import { rosterEditableDetachmentIds, rosterScope } from '@/lib/dmc/roster-scope'

// A chainable fake: every builder method returns the chain; maybeSingle() resolves the table's
// single row; awaiting the chain resolves the table's rows. Mirrors the two real shapes the
// helper reads (employees → maybeSingle, detachment_supervisors / sa_store_assignments → list).
function fakeSupabase(tables: Record<string, unknown>) {
  const calls: string[] = []
  return {
    calls,
    from(table: string) {
      calls.push(table)
      const data = tables[table]
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'or', 'in', 'limit']) chain[m] = () => chain
      chain.maybeSingle = async () => ({ data: Array.isArray(data) ? (data[0] ?? null) : data })
      chain.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: Array.isArray(data) ? data : data ? [data] : [] }).then(res)
      return chain
    },
  }
}

const ALL = ['det-1', 'det-2', 'det-3']

describe('rosterScope (the ONE roster-scope rule; scopeError and the page helper both read it)', () => {
  it("admin: 'all', without any lookup", async () => {
    const sb = fakeSupabase({})
    expect(await rosterScope(sb as never, 'u1', ['admin'])).toBe('all')
    expect(sb.calls).toEqual([])
  })
  it.each([['super_admin'], ['department_manager']])("%s alone (no injected admin bit): 'all', without any lookup", async (role) => {
    const sb = fakeSupabase({})
    expect(await rosterScope(sb as never, 'u1', [role])).toBe('all')
    expect(sb.calls).toEqual([])
  })
  it('an admin who is also a supervisor is still all (no lookup)', async () => {
    const sb = fakeSupabase({})
    expect(await rosterScope(sb as never, 'u1', ['supervisor', 'admin'])).toBe('all')
    expect(sb.calls).toEqual([])
  })
  it('SA only (not a supervisor): the detachments of their stores plus the ones they supervise (the actionable scope)', async () => {
    const sb = fakeSupabase({
      employees: [{ id: 'emp-1' }],
      detachment_supervisors: [{ detachment_id: 'det-1' }, { detachment_id: 'det-2' }],
      sa_store_assignments: [{ store_id: 's1', stores: { detachment_id: 'det-3' } }, { store_id: 's2', stores: [{ detachment_id: 'det-1' }] }, { store_id: 's3', stores: { detachment_id: null } }],
    })
    const got = await rosterScope(sb as never, 'u1', ['sa'])
    expect(got).toBeInstanceOf(Set)
    expect([...(got as Set<string>)].sort()).toEqual(['det-1', 'det-2', 'det-3'])
  })
  it('SA with no employee row: an empty set', async () => {
    const sb = fakeSupabase({ employees: null, sa_store_assignments: [] })
    expect([...(await rosterScope(sb as never, 'u1', ['sa']) as Set<string>)]).toEqual([])
  })
  it('supervisor only: the supervised detachments, and sa_store_assignments is never read', async () => {
    const sb = fakeSupabase({ employees: [{ id: 'emp-1' }], detachment_supervisors: [{ detachment_id: 'det-2' }] })
    expect([...(await rosterScope(sb as never, 'u1', ['supervisor']) as Set<string>)]).toEqual(['det-2'])
    expect(sb.calls).not.toContain('sa_store_assignments')
  })
  it('a role that can edit nothing: an empty set, no lookup', async () => {
    const sb = fakeSupabase({})
    expect([...(await rosterScope(sb as never, 'u1', ['guard']) as Set<string>)]).toEqual([])
    expect(sb.calls).toEqual([])
  })
})

describe('rosterEditableDetachmentIds (client gate for the roster actions; agrees with scopeError)', () => {
  it('admin: every candidate detachment, without any lookup', async () => {
    const sb = fakeSupabase({})
    expect(await rosterEditableDetachmentIds(sb as never, 'u1', ['admin'], ALL)).toEqual(ALL)
    expect(sb.calls).toEqual([])
  })

  it.each([['super_admin'], ['department_manager']])('%s alone: every candidate detachment, without any lookup', async (role) => {
    const sb = fakeSupabase({})
    expect(await rosterEditableDetachmentIds(sb as never, 'u1', [role], ALL)).toEqual(ALL)
    expect(sb.calls).toEqual([])
  })

  it('supervisor-only: just the detachments they supervise, narrowed to the candidates', async () => {
    const sb = fakeSupabase({
      employees: [{ id: 'emp-1' }],
      detachment_supervisors: [{ detachment_id: 'det-2' }, { detachment_id: 'det-9' }],
    })
    expect(await rosterEditableDetachmentIds(sb as never, 'u1', ['supervisor'], ALL)).toEqual(['det-2'])
  })

  it('supervisor with no employee row: nothing', async () => {
    const sb = fakeSupabase({ employees: null, detachment_supervisors: [] })
    expect(await rosterEditableDetachmentIds(sb as never, 'u1', ['supervisor'], ALL)).toEqual([])
  })

  it('SA (also a supervisor): the union of supervised detachments and store-assigned detachments', async () => {
    const sb = fakeSupabase({
      employees: [{ id: 'emp-1' }],
      detachment_supervisors: [{ detachment_id: 'det-1' }],
      sa_store_assignments: [{ store_id: 's1', stores: { detachment_id: 'det-3' } }, { store_id: 's2', stores: [{ detachment_id: 'det-3' }] }],
    })
    const got = await rosterEditableDetachmentIds(sb as never, 'u1', ['supervisor', 'sa'], ALL)
    expect([...got].sort()).toEqual(['det-1', 'det-3'])
  })

  it('SA only (not a supervisor): the detachments of their stores and supervised ones, narrowed to the candidates', async () => {
    const sb = fakeSupabase({
      employees: [{ id: 'emp-1' }],
      detachment_supervisors: [{ detachment_id: 'det-2' }],
      sa_store_assignments: [{ store_id: 's1', stores: { detachment_id: 'det-3' } }, { store_id: 's2', stores: { detachment_id: 'det-9' } }],
    })
    expect((await rosterEditableDetachmentIds(sb as never, 'u1', ['sa'], ALL)).sort()).toEqual(['det-2', 'det-3'])
  })

  it('a role that can edit nothing gets nothing', async () => {
    const sb = fakeSupabase({})
    expect(await rosterEditableDetachmentIds(sb as never, 'u1', ['guard'], ALL)).toEqual([])
  })
})

// A second login of the same SA (auth uid in employees.linked_user_ids, not employees.user_id).
// This fake applies the REAL alias filter and the employee_type filter, so a user_id-only lookup finds nothing.
describe('rosterScope: SA store leg is alias-aware and fails closed', () => {
  type Emp = { id: string; user_id: string; linked_user_ids: string[]; employee_type: string }
  function aliasFake(employees: Emp[], opts: { empError?: unknown } = {}) {
    const assignmentSaIds: unknown[] = []
    return {
      assignmentSaIds,
      from(table: string) {
        const eq: Array<[string, unknown]> = []
        let orExpr = ''
        const chain: Record<string, unknown> = {}
        chain.select = () => chain
        chain.in = () => chain
        chain.limit = () => chain
        chain.or = (e: string) => { orExpr = e; return chain }
        chain.eq = (c: string, v: unknown) => { eq.push([c, v]); if (table === 'sa_store_assignments' && c === 'sa_id') assignmentSaIds.push(v); return chain }
        // Real PostgREST: maybeSingle errors on >1 row (PGRST116). The helper must not rely on it.
        const matches = () => {
          const login = /user_id\.eq\.([^,]+)/.exec(orExpr)?.[1]
          const wantsSa = eq.some(([c, v]) => c === 'employee_type' && v === 'sa')
          return employees.filter((e) => (e.user_id === login || e.linked_user_ids.includes(login ?? '')) && (!wantsSa || e.employee_type === 'sa'))
        }
        chain.maybeSingle = async () => {
          if (opts.empError) return { data: null, error: opts.empError }
          const m = matches()
          return m.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'multiple rows' } } : { data: m[0] ? { id: m[0].id } : null, error: null }
        }
        const rows = table === 'sa_store_assignments' ? [{ store_id: 's1', stores: { detachment_id: 'det-3' } }] : []
        chain.then = (res: (v: unknown) => unknown) => Promise.resolve(
          table === 'employees'
            ? (opts.empError ? { data: null, error: opts.empError } : { data: matches().map((e) => ({ id: e.id, user_id: e.user_id })), error: null })
            : { data: rows, error: null },
        ).then(res)
        return chain
      },
    }
  }
  const SA: Emp = { id: 'emp-1', user_id: 'u1', linked_user_ids: ['u1-linked'], employee_type: 'sa' }

  it('the linked login gets the same store detachments as the primary login', async () => {
    const primary = await rosterScope(aliasFake([SA]) as never, 'u1', ['sa']) as Set<string>
    const sb = aliasFake([SA])
    const linked = await rosterScope(sb as never, 'u1-linked', ['sa']) as Set<string>
    expect([...primary]).toEqual(['det-3'])
    expect([...linked]).toEqual([...primary])
    expect(sb.assignmentSaIds).toEqual(['emp-1'])
  })
  it('a login with no SA employee row gets an empty set (never unrestricted) and reads no assignments', async () => {
    const sb = aliasFake([SA])
    const got = await rosterScope(sb as never, 'u-stranger', ['sa'])
    expect(got).toBeInstanceOf(Set)
    expect([...(got as Set<string>)]).toEqual([])
    expect(sb.assignmentSaIds).toEqual([])
  })
  it('uid is the primary login of E1 and an alias of E2: E1 wins (maybeSingle would have errored, giving no scope)', async () => {
    const e2: Emp = { id: 'emp-2', user_id: 'u2', linked_user_ids: ['u1'], employee_type: 'sa' }
    const sb = aliasFake([e2, SA])
    const got = await rosterScope(sb as never, 'u1', ['sa']) as Set<string>
    expect([...got]).toEqual(['det-3'])
    expect(sb.assignmentSaIds).toEqual(['emp-1'])
  })
  it('uid is an alias on two employees: ambiguous, so an empty set and no assignments read', async () => {
    const a: Emp = { id: 'emp-a', user_id: 'ua', linked_user_ids: ['shared'], employee_type: 'sa' }
    const b: Emp = { id: 'emp-b', user_id: 'ub', linked_user_ids: ['shared'], employee_type: 'sa' }
    const sb = aliasFake([a, b])
    expect([...(await rosterScope(sb as never, 'shared', ['sa']) as Set<string>)]).toEqual([])
    expect(sb.assignmentSaIds).toEqual([])
  })
  it('an employee row that is not an SA contributes no store detachments', async () => {
    const got = await rosterScope(aliasFake([{ ...SA, employee_type: 'guard' }]) as never, 'u1-linked', ['sa']) as Set<string>
    expect([...got]).toEqual([])
  })
  it('an unreadable employee lookup fails closed (empty set) and is logged', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const got = await rosterScope(aliasFake([SA], { empError: { message: 'boom' } }) as never, 'u1', ['sa']) as Set<string>
    expect([...got]).toEqual([])
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('SA employee lookup failed'), expect.anything())
    spy.mockRestore()
  })
})
