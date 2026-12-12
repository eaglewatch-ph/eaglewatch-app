import { describe, expect, it, vi } from 'vitest'
import { employeeFullNameForUser } from './full-name-for-user'

type Row = { user_id: string | null; full_name: string | null; linked_user_ids: string[] }
// Applies the real alias filter the helper asks for (user_id.eq.X,linked_user_ids.cs.{X}).
function fakeSupabase(rows: Row[], error: unknown = null) {
  return {
    from: () => {
      let expr = ''
      const chain = {
        select: () => chain,
        or: (e: string) => { expr = e; return chain },
        then: (res: (v: unknown) => unknown) => {
          const uid = /user_id\.eq\.([^,]+)/.exec(expr)?.[1] ?? ''
          const data = rows.filter((r) => r.user_id === uid || r.linked_user_ids.includes(uid)).map(({ user_id, full_name }) => ({ user_id, full_name }))
          return Promise.resolve({ data: error ? null : data, error }).then(res)
        },
      }
      return chain
    },
  }
}
const SA: Row = { user_id: 'u1', full_name: 'Dela Cruz, Juan', linked_user_ids: ['u1-linked'] }

describe('employeeFullNameForUser', () => {
  it('primary login and linked login resolve the same name', async () => {
    expect(await employeeFullNameForUser(fakeSupabase([SA]), 'u1')).toBe('Dela Cruz, Juan')
    expect(await employeeFullNameForUser(fakeSupabase([SA]), 'u1-linked')).toBe('Dela Cruz, Juan')
  })
  it('no employee: null (caller falls back to the email)', async () => {
    expect(await employeeFullNameForUser(fakeSupabase([SA]), 'u-stranger')).toBeNull()
  })
  it('an alias listed on two employees is ambiguous: null, not a guess', async () => {
    const other: Row = { user_id: 'u2', full_name: 'Reyes, Ana', linked_user_ids: ['u1-linked'] }
    expect(await employeeFullNameForUser(fakeSupabase([SA, other]), 'u1-linked')).toBeNull()
  })
  it('the primary login wins when it is also someone elses alias', async () => {
    const other: Row = { user_id: 'u2', full_name: 'Reyes, Ana', linked_user_ids: ['u1'] }
    expect(await employeeFullNameForUser(fakeSupabase([SA, other]), 'u1')).toBe('Dela Cruz, Juan')
  })
  it('an unreadable lookup is null and logged', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await employeeFullNameForUser(fakeSupabase([SA], { message: 'boom' }), 'u1')).toBeNull()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
