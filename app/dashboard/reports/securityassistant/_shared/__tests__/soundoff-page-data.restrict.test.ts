import { describe, it, expect, vi } from 'vitest'
import { buildSoundoffPageData } from '../soundoff-page-data'

// Chainable, awaitable stand-in for the supabase query builder. Every query resolves to
// { data: [], error: null } except the clients lookup; calls on the `detachments` table are recorded
// so a test can assert which `.in(column, ids)` filters the detachment list carried.
// `employee` is what the SA employee lookup resolves to (maybeSingle): a row, null (no match), or an error.
// The fake applies the real alias filter: only a row whose user_id equals the login OR whose linked_user_ids
// holds it matches, and only when the query asked for employee_type = 'sa' (otherwise the row is not an SA).
type EmpRow = { id: string; user_id: string | null; linked_user_ids: string[]; employee_type: string }
function fakeSupabase(opts: { employees?: EmpRow[]; employeeError?: unknown } = {}) {
  const employees = opts.employees ?? [{ id: 'e1', user_id: 'u1', linked_user_ids: [], employee_type: 'sa' }]
  const detachmentIn: Array<{ column: string; ids: unknown }> = []
  const tablesQueried: string[] = []
  const employeeFilters: { or?: string; eq: Array<[string, unknown]> } = { eq: [] }
  const assignmentEmployeeIds: unknown[] = []
  const assignmentPositions: unknown[] = []
  const rpc = vi.fn(async (name: string) =>
    name === 'load_store_groups'
      ? { data: { branches: [], names: [], relievers: [] }, error: null }
      : { data: [], error: null })
  const matchingEmployees = () => {
    const login = /user_id\.eq\.([^,]+)/.exec(employeeFilters.or ?? '')?.[1]
    const wantsSa = employeeFilters.eq.some(([c, v]) => c === 'employee_type' && v === 'sa')
    return employees.filter((e) => (e.user_id === login || e.linked_user_ids.includes(login ?? '')) && (!wantsSa || e.employee_type === 'sa'))
  }
  const chain = (table: string): unknown => {
    const result = { data: table === 'detachment_supervisors' ? [{ detachment_id: 'd-own' }] : [], error: null }
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        // The SA employee lookup is awaited as a LIST (every alias match); maybeSingle() below errors on >1 row like PostgREST.
        if (prop === 'then') return (res: (v: unknown) => unknown) => res(table === 'employees'
          ? (opts.employeeError ? { data: null, error: opts.employeeError } : { data: matchingEmployees().map((e) => ({ id: e.id, user_id: e.user_id })), error: null })
          : result)
        if (prop === 'single' && table === 'clients') return () => Promise.resolve({ data: { id: 'c1' }, error: null })
        if (table === 'employees' && prop === 'or') return (expr: string) => { employeeFilters.or = expr; return proxy }
        if (table === 'employees' && prop === 'eq') return (col: string, val: unknown) => { employeeFilters.eq.push([col, val]); return proxy }
        if (table === 'detachment_supervisors' && prop === 'eq') return (col: string, val: unknown) => { if (col === 'employee_id') assignmentEmployeeIds.push(val); if (col === 'position') assignmentPositions.push(val); return proxy }
        if (prop === 'maybeSingle' && table === 'employees') {
          return () => {
            if (opts.employeeError) return Promise.resolve({ data: null, error: opts.employeeError })
            const m = matchingEmployees()
            if (m.length > 1) return Promise.resolve({ data: null, error: { code: 'PGRST116', message: 'multiple rows' } })
            return Promise.resolve({ data: m[0] ? { id: m[0].id } : null, error: null })
          }
        }
        if (prop === 'in' && table === 'detachments') {
          return (column: string, ids: unknown) => { detachmentIn.push({ column, ids }); return proxy }
        }
        return () => proxy
      },
      apply() { return proxy },
    })
    return proxy
  }
  return { from: (table: string) => { tablesQueried.push(table); return chain(table) }, rpc, detachmentIn, tablesQueried, employeeFilters, assignmentEmployeeIds, assignmentPositions }
}

const args = (supabase: unknown, extra: Record<string, unknown> = {}) => ({
  supabase: supabase as never, clientName: 'Planet Sports', userId: 'u1', isAdmin: true, isSA: false, dateStr: '2026-10-02', ...extra,
})

describe('buildSoundoffPageData — restrictToDetachmentIds (head SA "My stores")', () => {
  it('applies .in("id", ids) to the detachment list when given a list', async () => {
    const sb = fakeSupabase()
    await buildSoundoffPageData(args(sb, { restrictToDetachmentIds: ['d-own'] }))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: ['d-own'] }])
  })

  it('applies no id filter when null or omitted', async () => {
    const a = fakeSupabase()
    await buildSoundoffPageData(args(a, { restrictToDetachmentIds: null }))
    expect(a.detachmentIn).toEqual([])
    const b = fakeSupabase()
    await buildSoundoffPageData(args(b))
    expect(b.detachmentIn).toEqual([])
  })

  it('an empty own list matches no store (never falls back to the whole client)', async () => {
    const sb = fakeSupabase()
    await buildSoundoffPageData(args(sb, { restrictToDetachmentIds: [] }))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: ['00000000-0000-0000-0000-000000000000'] }])
  })

  it('headClientIds containing the client lifts an SA-only viewer\'s own-assignment scope, so "All" is the whole client', async () => {
    const own = fakeSupabase()
    await buildSoundoffPageData(args(own, { isAdmin: false, isSA: true }))
    expect(own.detachmentIn.length).toBe(1) // ordinary SA: scoped by .in('id', assigned)
    const head = fakeSupabase()
    await buildSoundoffPageData(args(head, { isAdmin: false, isSA: true, headClientIds: ['c1'] }))
    expect(head.detachmentIn).toEqual([])
  })

  it('headClientIds for an UNRELATED client does not lift the scope (no leak)', async () => {
    const sb = fakeSupabase()
    await buildSoundoffPageData(args(sb, { isAdmin: false, isSA: true, headClientIds: ['c-other'] }))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: ['d-own'] }])
  })

  it('headClientIds [] behaves exactly as before', async () => {
    const a = fakeSupabase()
    await buildSoundoffPageData(args(a, { isAdmin: false, isSA: true, headClientIds: [] }))
    const b = fakeSupabase()
    await buildSoundoffPageData(args(b, { isAdmin: false, isSA: true }))
    expect(a.detachmentIn).toEqual([{ column: 'id', ids: ['d-own'] }])
    expect(a.detachmentIn).toEqual(b.detachmentIn)
  })
})

// A second login of the same SA (auth user in employees.linked_user_ids, not employees.user_id).
describe('buildSoundoffPageData — SA scope is alias-aware and fails closed', () => {
  const NONE = '00000000-0000-0000-0000-000000000000'
  const SA_ROW: EmpRow = { id: 'e1', user_id: 'u1', linked_user_ids: ['u1-linked'], employee_type: 'sa' }
  const saArgs = (sb: unknown, userId: string) => args(sb, { isAdmin: false, isSA: true, userId })

  it('the primary login and the linked login resolve the same SA employee and get the same stores', async () => {
    const primary = fakeSupabase({ employees: [SA_ROW] })
    await buildSoundoffPageData(saArgs(primary, 'u1'))
    const linked = fakeSupabase({ employees: [SA_ROW] })
    await buildSoundoffPageData(saArgs(linked, 'u1-linked'))
    expect(primary.detachmentIn).toEqual([{ column: 'id', ids: ['d-own'] }])
    expect(linked.detachmentIn).toEqual(primary.detachmentIn)
    expect(linked.assignmentEmployeeIds).toEqual(['e1'])
    // the lookup asks for the alias match, restricted to employee_type 'sa'
    expect(linked.employeeFilters.or).toBe('user_id.eq.u1-linked,linked_user_ids.cs.{u1-linked}')
    expect(linked.employeeFilters.eq).toContainEqual(['employee_type', 'sa'])
  })

  it('uid is the primary login of E1 and an alias of E2: E1 wins, scope = E1 stores (maybeSingle would have errored to NO stores)', async () => {
    const e2: EmpRow = { id: 'e2', user_id: 'u2', linked_user_ids: ['u1'], employee_type: 'sa' }
    const sb = fakeSupabase({ employees: [e2, SA_ROW] })
    await buildSoundoffPageData(saArgs(sb, 'u1'))
    expect(sb.assignmentEmployeeIds).toEqual(['e1'])
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: ['d-own'] }])
  })

  it('uid is an alias on two employees: ambiguous, so an empty scope (no assignments read)', async () => {
    const a: EmpRow = { id: 'ea', user_id: 'ua', linked_user_ids: ['shared'], employee_type: 'sa' }
    const b: EmpRow = { id: 'eb', user_id: 'ub', linked_user_ids: ['shared'], employee_type: 'sa' }
    const sb = fakeSupabase({ employees: [a, b] })
    await buildSoundoffPageData(saArgs(sb, 'shared'))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: [NONE] }])
    expect(sb.assignmentEmployeeIds).toEqual([])
  })

  it('a login with NO employee row sees no store (empty scope, never the whole client)', async () => {
    const sb = fakeSupabase({ employees: [SA_ROW] })
    await buildSoundoffPageData(saArgs(sb, 'u-stranger'))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: [NONE] }])
    expect(sb.assignmentEmployeeIds).toEqual([]) // no assignments were even looked up
  })

  it('a guard-type employee row is not treated as an SA (empty scope)', async () => {
    const sb = fakeSupabase({ employees: [{ ...SA_ROW, employee_type: 'guard' }] })
    await buildSoundoffPageData(saArgs(sb, 'u1'))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: [NONE] }])
  })

  it('an unreadable employee lookup fails closed (empty scope) and is logged', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const sb = fakeSupabase({ employeeError: { message: 'boom', code: 'PGRST116' } })
    await buildSoundoffPageData(saArgs(sb, 'u1'))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: [NONE] }])
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('viewer employee lookup failed'), expect.anything())
    spy.mockRestore()
  })

  it('a head of THIS client still sees the whole client (no employee lookup, no restriction)', async () => {
    const sb = fakeSupabase({ employees: [] })
    await buildSoundoffPageData({ ...saArgs(sb, 'u-stranger'), headClientIds: ['c1'] })
    expect(sb.detachmentIn).toEqual([])
    expect(sb.employeeFilters.or).toBeUndefined()
  })
})

// RLS now returns a supervisor only the rows filed at their own sites, so listing the whole client would draw every
// other store with a false "no sound-off". The pages pass isAdmin = the ADMIN TIER only; a pure supervisor is scoped
// to their own detachment_supervisors stores (every position), like resolveDmcScope.
describe('buildSoundoffPageData — pure supervisor is scoped to own stores (no false "no sound-off")', () => {
  const NONE = '00000000-0000-0000-0000-000000000000'
  const SUP_ROW: EmpRow = { id: 'e-sup', user_id: 'u1', linked_user_ids: [], employee_type: 'supervisor' }
  const supArgs = (sb: unknown) => args(sb, { isAdmin: false, isSA: false })

  it('lists only the supervisor\'s own stores, across every position', async () => {
    const sb = fakeSupabase({ employees: [SUP_ROW] })
    await buildSoundoffPageData(supArgs(sb))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: ['d-own'] }])
    expect(sb.assignmentEmployeeIds).toContain('e-sup')
    expect(sb.assignmentPositions).toEqual([])
  })

  it('no employee row is an empty scope, never the whole client', async () => {
    const sb = fakeSupabase({ employees: [] })
    await buildSoundoffPageData(supArgs(sb))
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: [NONE] }])
  })

  it('an unreadable employee lookup is an empty scope too', async () => {
    const sb = fakeSupabase({ employeeError: { message: 'boom' } })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await buildSoundoffPageData(supArgs(sb))
    spy.mockRestore()
    expect(sb.detachmentIn).toEqual([{ column: 'id', ids: [NONE] }])
  })

  it('the admin tier keeps the whole client', async () => {
    const sb = fakeSupabase({ employees: [SUP_ROW] })
    await buildSoundoffPageData(args(sb, { isAdmin: true, isSA: false }))
    expect(sb.detachmentIn).toEqual([])
  })
})
