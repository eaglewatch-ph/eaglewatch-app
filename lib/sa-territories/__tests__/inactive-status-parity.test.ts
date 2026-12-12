import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

// sa_territory_inactive_statuses() (supabase/migrations/20261117100000_sa_territory_proposals.sql) is the SQL mirror of
// EMPLOYEE_INACTIVE_STATUSES: the proposal functions refuse a target in one of these statuses. If the TS list grows, the SQL
// list must follow (in a new migration), and this test fails until it does.
const MIGRATION = join(process.cwd(), 'supabase/migrations/20261117100000_sa_territory_proposals.sql')

describe('sa_territory_inactive_statuses parity', () => {
  it('lists exactly the statuses in EMPLOYEE_INACTIVE_STATUSES', () => {
    const sql = readFileSync(MIGRATION, 'utf8')
    const fn = /FUNCTION public\.sa_territory_inactive_statuses\(\)[\s\S]*?\$fn\$([\s\S]*?)\$fn\$/.exec(sql)
    expect(fn, 'sa_territory_inactive_statuses() definition not found').not.toBeNull()
    const array = /ARRAY\[([^\]]*)\]/.exec(fn![1])
    expect(array, 'ARRAY[...] not found in sa_territory_inactive_statuses()').not.toBeNull()
    const sqlStatuses = [...array![1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1])
    expect([...sqlStatuses].sort()).toEqual([...EMPLOYEE_INACTIVE_STATUSES].sort())
  })
})
