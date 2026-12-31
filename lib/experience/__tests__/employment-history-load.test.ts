import { beforeEach, describe, expect, it, vi } from 'vitest'

// A read error on any of the three reads used to come back as an empty history, so a guard or SA
// saw "no prior service" instead of being told the history could not load.

type Table = { many?: unknown[]; one?: unknown }
const h = vi.hoisted(() => ({
  tables: {} as Record<string, { many?: unknown[]; one?: unknown }>,
  errors: [] as string[],
  siblingError: false,
  adminCalls: 0,
  adminIns: [] as unknown[][],
}))

const EPISODES = 'employee_employment_episodes'

// The session client refuses the episodes table; only the service-role client serves it.
function fakeClient(admin = false) {
  return {
    from: (table: string) => {
      if (admin !== (table === EPISODES)) throw new Error(`${table} read on the ${admin ? 'service-role' : 'session'} client`)
      let single = false
      let only: unknown[] | null = null
      const chain: any = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              // The sibling lookup is the one employees read that is not a maybeSingle.
              if (h.errors.includes(table) || (table === 'employees' && !single && h.siblingError)) return Promise.resolve({ data: null, error: { code: 'XX000', message: 'db text' } }).then(res)
              const t: Table = h.tables[table] ?? {}
              const many = (t.many ?? []).filter((r) => !only || only.includes((r as { employee_id?: unknown }).employee_id))
              return Promise.resolve({ data: single ? (t.one ?? null) : many, error: null }).then(res)
            }
          }
          return (...args: unknown[]) => {
            if (prop === 'maybeSingle' || prop === 'single') single = true
            if (prop === 'in' && admin) { h.adminIns.push(args); only = args[1] as unknown[] }
            return chain
          }
        },
      })
      return chain
    },
  }
}

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { h.adminCalls += 1; return fakeClient(true) } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-09-10' }))

import { loadEmploymentHistory } from '../employment-history-load'
import { EmploymentHistoryReadError } from '../employment-history-read-error'

beforeEach(() => {
  h.errors = []
  h.siblingError = false
  h.adminCalls = 0
  h.adminIns = []
  h.tables = {
    employees: { one: { person_group_id: 'pg-1' }, many: [{ id: 'emp-1' }] },
    employee_employment_episodes: {
      many: [{ employee_id: 'emp-1', guard_code: 'G-1', start_date: '2020-01-01', end_date: '2021-01-01', exit_reason: null, source: 'hr' }],
    },
  }
})

describe('loadEmploymentHistory read errors', () => {
  it('loads the history when no read errors', async () => {
    const hist = await loadEmploymentHistory(fakeClient(), 'emp-1')
    expect(hist.employments).toHaveLength(1)
  })

  it('a read error on the episodes read rejects with EmploymentHistoryReadError instead of returning an empty history', async () => {
    h.errors = ['employee_employment_episodes']
    await expect(loadEmploymentHistory(fakeClient(), 'emp-1')).rejects.toBeInstanceOf(EmploymentHistoryReadError)
  })

  it('a read error on the person-group read rejects with EmploymentHistoryReadError', async () => {
    h.errors = ['employees']
    await expect(loadEmploymentHistory(fakeClient(), 'emp-1')).rejects.toBeInstanceOf(EmploymentHistoryReadError)
  })

  it('a read error on the sibling employees read rejects with EmploymentHistoryReadError', async () => {
    h.siblingError = true
    await expect(loadEmploymentHistory(fakeClient(), 'emp-1')).rejects.toBeInstanceOf(EmploymentHistoryReadError)
  })

  it('no employees row (maybeSingle -> null) is not an error', async () => {
    h.tables.employees = {}
    await expect(loadEmploymentHistory(fakeClient(), 'emp-1')).resolves.toBeDefined()
  })
})

// The episodes read uses the service role, so the ids it is given are its only limit.
describe('loadEmploymentHistory service-role read', () => {
  const stint = (employee_id: string, start_date: string, end_date: string) =>
    ({ employee_id, guard_code: 'G-1', start_date, end_date, exit_reason: 'resigned', source: 'hr' })

  // Catches: the older record of the same person dropping out, or someone else's stints coming along.
  it('reads episodes for exactly the person\'s own ids, the older record included', async () => {
    h.tables.employees = { one: { person_group_id: 'pg-1' }, many: [{ id: 'emp-1' }, { id: 'emp-old' }] }
    h.tables[EPISODES] = { many: [
      stint('emp-1', '2022-01-01', '2023-01-01'),
      stint('emp-old', '2018-01-01', '2019-01-01'),
      stint('emp-other', '2015-01-01', '2016-01-01'),
    ] }
    const hist = await loadEmploymentHistory(fakeClient(), 'emp-1')
    expect(h.adminIns).toEqual([['employee_id', ['emp-1', 'emp-old']]])
    expect(hist.employments).toHaveLength(2)
  })

  // Catches: an id the caller cannot see being handed to the service role as it came in.
  it.each([
    ['no employees row', {}],
    ['a grouped person whose sibling read comes back empty', { one: { person_group_id: 'pg-1' }, many: [] }],
  ])('%s gives an empty history and never creates the service-role client', async (_label, employees) => {
    h.tables.employees = employees
    const hist = await loadEmploymentHistory(fakeClient(), 'emp-1')
    expect(hist.employments).toEqual([])
    expect(h.adminCalls).toBe(0)
  })

  it('a visible person with no group is read by their own id', async () => {
    h.tables.employees = { one: { person_group_id: null } }
    await loadEmploymentHistory(fakeClient(), 'emp-1')
    expect(h.adminIns).toEqual([['employee_id', ['emp-1']]])
  })
})
