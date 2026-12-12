// findEmployeeIdForUserRead (#2096): a failed employees READ is reported as readFailed, never as "no employee linked".
// null + readFailed:false stays the genuine no / ambiguous match.
import { describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

import { findEmployeeIdForUserRead } from '../auth'

const U = 'u1'
// The mock hands the rows back in the order the database would WITHOUT an ORDER BY only when none was asked for: a `.order('id')`
// (ascending) sorts them, so the test sees what the query actually requested.
const client = (res: Record<string, unknown>) => ({
  from: () => ({
    select: () => ({
      or: () => {
        let asc = false
        const b = {
          order: (col: string, opts?: { ascending?: boolean }) => { asc = col === 'id' && opts?.ascending !== false; return b },
          then: (ok: (v: unknown) => unknown) => {
            const data = Array.isArray(res.data) && asc ? [...(res.data as { id: string }[])].sort((x, y) => x.id.localeCompare(y.id)) : res.data
            return Promise.resolve({ ...res, data }).then(ok)
          },
        }
        return b
      },
    }),
  }),
})

describe('findEmployeeIdForUserRead', () => {
  it('a Supabase error is readFailed, not "no employee"', async () => {
    expect(await findEmployeeIdForUserRead(client({ data: null, error: { message: 'db down' } }), U)).toEqual({ employeeId: null, readFailed: true })
  })
  it('a dead connection (status 0) is readFailed', async () => {
    expect(await findEmployeeIdForUserRead(client({ data: null, error: null, status: 0 }), U)).toEqual({ employeeId: null, readFailed: true })
  })
  it('an empty result is a genuine no-link (readFailed false)', async () => {
    expect(await findEmployeeIdForUserRead(client({ data: [], error: null, status: 200 }), U)).toEqual({ employeeId: null, readFailed: false })
  })
  it('an ambiguous alias match is a genuine null (readFailed false)', async () => {
    const rows = [{ id: 'e1', user_id: 'other' }, { id: 'e2', user_id: 'other2' }]
    expect(await findEmployeeIdForUserRead(client({ data: rows, error: null, status: 200 }), U)).toEqual({ employeeId: null, readFailed: false })
  })
  it('a primary match resolves', async () => {
    expect(await findEmployeeIdForUserRead(client({ data: [{ id: 'e1', user_id: U }], error: null, status: 200 }), U)).toEqual({ employeeId: 'e1', readFailed: false })
  })
  // The SQL phone reader takes the LOWEST primary employee id (beyond12__caller_employee_id's tie rule); the portal must land on the same
  // employee, whatever order the database returns the two primary rows in, or one login gets two different detachment scopes.
  it('two primary rows for one login resolve to the lowest id, even when the higher id is returned first', async () => {
    const rows = [{ id: 'e9', user_id: U }, { id: 'e2', user_id: U }]
    expect(await findEmployeeIdForUserRead(client({ data: rows, error: null, status: 200 }), U)).toEqual({ employeeId: 'e2', readFailed: false })
  })
})
