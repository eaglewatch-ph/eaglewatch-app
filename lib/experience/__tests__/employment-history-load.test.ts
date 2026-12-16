import { beforeEach, describe, expect, it, vi } from 'vitest'

// A read error on any of the three reads used to come back as an empty history, so a guard or SA
// saw "no prior service" instead of being told the history could not load.

type Table = { many?: unknown[]; one?: unknown }
const h = vi.hoisted(() => ({ tables: {} as Record<string, { many?: unknown[]; one?: unknown }>, errors: [] as string[], siblingError: false }))

function fakeClient() {
  return {
    from: (table: string) => {
      let single = false
      const chain: any = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              // The sibling lookup is the one employees read that is not a maybeSingle.
              if (h.errors.includes(table) || (table === 'employees' && !single && h.siblingError)) return Promise.resolve({ data: null, error: { code: 'XX000', message: 'db text' } }).then(res)
              const t: Table = h.tables[table] ?? {}
              return Promise.resolve({ data: single ? (t.one ?? null) : (t.many ?? []), error: null }).then(res)
            }
          }
          return () => { if (prop === 'maybeSingle' || prop === 'single') single = true; return chain }
        },
      })
      return chain
    },
  }
}

vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-09-10' }))

import { loadEmploymentHistory } from '../employment-history-load'
import { EmploymentHistoryReadError } from '../employment-history-read-error'

beforeEach(() => {
  h.errors = []
  h.siblingError = false
  h.tables = {
    employees: { one: { person_group_id: 'pg-1' }, many: [{ id: 'emp-1' }] },
    employee_employment_episodes: {
      many: [{ guard_code: 'G-1', start_date: '2020-01-01', end_date: '2021-01-01', exit_reason: null, source: 'hr' }],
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
