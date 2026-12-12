import { describe, expect, it } from 'vitest'
import { employeeForUser, pickPrimaryOrLoneAlias } from './employee-for-user'

type Row = { id: string; user_id: string | null; linked_user_ids: string[]; employee_type: string }
// Applies the real alias filter + type filter + order like PostgREST. Awaiting the chain resolves ALL matching
// rows; maybeSingle()/single() error on >1 row (PGRST116) exactly as the real API does, so a caller that used
// them would see an error here.
function fakeSupabase(rows: Row[], error: unknown = null) {
  const seen = { selects: [] as string[], limit: false, single: false }
  return {
    seen,
    from: () => {
      let expr = ''
      let types: string[] | null = null
      let order: { column: string; ascending: boolean } | null = null
      const matches = () => {
        const uid = /user_id\.eq\.([^,]+)/.exec(expr)?.[1] ?? ''
        let out = rows.filter((r) => (r.user_id === uid || r.linked_user_ids.includes(uid)) && (!types || types.includes(r.employee_type)))
        if (order) {
          const o = order
          out = [...out].sort((a, b) => String(a[o.column as keyof Row]).localeCompare(String(b[o.column as keyof Row])) * (o.ascending ? 1 : -1))
        }
        return out
      }
      const chain: Record<string, unknown> = {
        select: (s: string) => { seen.selects.push(s); return chain },
        or: (e: string) => { expr = e; return chain },
        eq: (_c: string, v: string) => { types = [v]; return chain },
        in: (_c: string, v: string[]) => { types = v; return chain },
        order: (column: string, o: { ascending: boolean }) => { order = { column, ascending: o.ascending }; return chain },
        limit: () => { seen.limit = true; return chain },
        maybeSingle: async () => {
          seen.single = true
          const m = matches()
          return m.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'multiple rows' } } : { data: m[0] ?? null, error: null }
        },
        then: (res: (v: unknown) => unknown) => Promise.resolve(error ? { data: null, error } : { data: matches(), error: null }).then(res),
      }
      return chain
    },
  }
}
const E1: Row = { id: 'e1', user_id: 'u1', linked_user_ids: ['u1-linked'], employee_type: 'sa' }
const idOf = (r: { row: { id?: string } | null }) => r.row?.id ?? null

describe('employeeForUser', () => {
  it('primary login and linked login resolve the same employee', async () => {
    expect(idOf(await employeeForUser(fakeSupabase([E1]), 'u1', 'id'))).toBe('e1')
    expect(idOf(await employeeForUser(fakeSupabase([E1]), 'u1-linked', 'id'))).toBe('e1')
  })
  it('no employee: row null, no error', async () => {
    expect(await employeeForUser(fakeSupabase([E1]), 'u-stranger', 'id')).toEqual({ row: null, error: null })
  })
  it('uid is primary on E1 and an alias on E2: the primary row wins (not a PGRST116 lockout)', async () => {
    const e2: Row = { id: 'e2', user_id: 'u2', linked_user_ids: ['u1'], employee_type: 'sa' }
    expect(idOf(await employeeForUser(fakeSupabase([e2, E1]), 'u1', 'id'))).toBe('e1')
    expect(idOf(await employeeForUser(fakeSupabase([E1, e2]), 'u1', 'id'))).toBe('e1')
  })
  it('uid is an alias on E1 and E2: ambiguous, so null (empty scope), never a guess', async () => {
    const a: Row = { id: 'e1', user_id: 'u1', linked_user_ids: ['shared'], employee_type: 'sa' }
    const b: Row = { id: 'e2', user_id: 'u2', linked_user_ids: ['shared'], employee_type: 'sa' }
    expect(await employeeForUser(fakeSupabase([a, b]), 'shared', 'id')).toEqual({ row: null, error: null })
  })
  it('never uses maybeSingle/limit(1) (they would error or pick the wrong person)', async () => {
    const sb = fakeSupabase([E1])
    await employeeForUser(sb, 'u1', 'id', { types: ['sa'], order: { column: 'employee_type' } })
    expect(sb.seen.single).toBe(false)
    expect(sb.seen.limit).toBe(false)
  })
  it('each shape selects a fixed column list that always carries user_id', async () => {
    const sb = fakeSupabase([E1])
    await employeeForUser(sb, 'u1', 'id')
    await employeeForUser(sb, 'u1', 'name')
    await employeeForUser(sb, 'u1', 'identity')
    expect(sb.seen.selects).toEqual([
      'user_id, id',
      'user_id, full_name',
      'user_id, id, employee_type, detachment_id, shift, guard_code, full_name, detachments!detachment_id(name)',
    ])
  })
  it('type filter: one type uses eq, several use in; rows of another type are ignored', async () => {
    const guard: Row = { id: 'g1', user_id: 'u1', linked_user_ids: [], employee_type: 'guard' }
    expect(await employeeForUser(fakeSupabase([guard]), 'u1', 'id', { types: ['sa'] })).toEqual({ row: null, error: null })
    expect(idOf(await employeeForUser(fakeSupabase([guard]), 'u1', 'id', { types: ['sa', 'guard'] }))).toBe('g1')
  })
  it('order breaks a tie between two primary rows (guard before sa)', async () => {
    const sa: Row = { id: 's1', user_id: 'u1', linked_user_ids: [], employee_type: 'sa' }
    const guard: Row = { id: 'g1', user_id: 'u1', linked_user_ids: [], employee_type: 'guard' }
    expect(idOf(await employeeForUser(fakeSupabase([sa, guard]), 'u1', 'id', { order: { column: 'employee_type', ascending: true } }))).toBe('g1')
  })
  it('a read error comes back as error with a null row (the caller decides: log, or fatal)', async () => {
    const r = await employeeForUser(fakeSupabase([E1], { message: 'boom' }), 'u1', 'id')
    expect(r.row).toBeNull()
    expect(r.error).toEqual({ message: 'boom' })
  })
})

describe('pickPrimaryOrLoneAlias', () => {
  it('primary beats alias; lone alias used; two aliases null; empty null', () => {
    expect(pickPrimaryOrLoneAlias([{ user_id: 'x' }, { user_id: 'u' }], 'u')).toEqual({ user_id: 'u' })
    expect(pickPrimaryOrLoneAlias([{ user_id: 'x' }], 'u')).toEqual({ user_id: 'x' })
    expect(pickPrimaryOrLoneAlias([{ user_id: 'x' }, { user_id: 'y' }], 'u')).toBeNull()
    expect(pickPrimaryOrLoneAlias([], 'u')).toBeNull()
  })
})
