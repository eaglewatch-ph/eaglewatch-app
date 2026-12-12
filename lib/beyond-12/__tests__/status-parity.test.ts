import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES } from '@/lib/employee-statuses'

// beyond12__active_statuses() in the RPC migration is a COPY of EMPLOYEE_ACTIVE_WORKFORCE_STATUSES (a guard search and the
// eligibility checks run in SQL). This test reads the array literal out of the migration so the two cannot drift apart.

const DIR = join(__dirname, '..', '..', '..', 'supabase', 'migrations')

function sqlStatuses(): string[] {
  const file = readdirSync(DIR).find((f) => /^20261205100100_.*\.sql$/.test(f))
  expect(file, 'the Beyond 12 RPC migration exists').toBeTruthy()
  const sql = readFileSync(join(DIR, file as string), 'utf8')
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.beyond12__active_statuses()')
  expect(start).toBeGreaterThan(-1)
  const arrayStart = sql.indexOf('ARRAY[', start)
  const arrayEnd = sql.indexOf(']', arrayStart)
  return [...sql.slice(arrayStart, arrayEnd).matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1])
}

describe('beyond12__active_statuses() parity', () => {
  it('lists exactly EMPLOYEE_ACTIVE_WORKFORCE_STATUSES', () => {
    const sql = sqlStatuses()
    expect(sql.length).toBeGreaterThan(10)
    expect([...sql].sort()).toEqual([...EMPLOYEE_ACTIVE_WORKFORCE_STATUSES].sort())
  })

  it('has no duplicates', () => {
    const sql = sqlStatuses()
    expect(new Set(sql).size).toBe(sql.length)
  })
})
