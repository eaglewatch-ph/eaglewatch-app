// lib/guard-requests/__tests__/coguard-excluded-parity.test.ts
// The "which guards are the co-guards of a swap / consecutive-DO request" rule used to live in TS (notifications.ts
// COGUARD_EXCLUDED_STATUSES: the permanent-out statuses plus the AWOL stages) and, since migration 20261216100000 (#2272), is DERIVED IN SQL by the
// seed trigger guard_requests_seed_coguard_votes(), which writes the vote rows (its newest definition is 20261221100000, #2321: the live function). The notification fan-out still reads the TS list, so the two halves
// must stay one rule. Nothing in the type system ties them together: this test parses the migration and asserts the two halves still agree
// (pattern: lib/experience/undated-exit-parity.test.ts). Edit one, this fails until you edit the other.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { COGUARD_EXCLUDED_STATUSES } from '../notifications'

const MIGRATION = join(process.cwd(), 'supabase/migrations/20261221100000_guard_request_filing_scope.sql')

describe('co-guard exclusion rule: TS <-> SQL parity', () => {
  const sql = readFileSync(MIGRATION, 'utf8')
  const seed = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.guard_requests_seed_coguard_votes'))

  it('c_excluded in the seed trigger is set-equal to COGUARD_EXCLUDED_STATUSES', () => {
    const m = sql.match(/c_excluded\s+constant\s+text\[\]\s*:=\s*ARRAY\[([^\]]*)\]/)
    expect(m, 'could not find the c_excluded array in the migration').toBeTruthy()
    const sqlSet = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort()
    expect(sqlSet.length).toBeGreaterThan(0)
    expect(sqlSet).toEqual([...COGUARD_EXCLUDED_STATUSES].sort())
  })

  it('the seed trigger derives the set from the request store, minus the subject guard, minus the excluded statuses', () => {
    const fn = seed.slice(0, seed.indexOf('$$;'))
    expect(fn).toMatch(/e\.detachment_id\s*=\s*NEW\.detachment_id/)
    expect(fn).toMatch(/e\.id\s*<>\s*NEW\.subject_guard_id/)
    expect(fn).toMatch(/e\.status\s*<>\s*ALL\s*\(\s*c_excluded\s*\)/)
  })

  it('the seed trigger applies no login filter (guards without an account are co-guards too)', () => {
    const fn = seed.slice(0, seed.indexOf('$$;'))
    expect(fn).not.toMatch(/e\.user_id/)
    expect(fn).not.toMatch(/e\.employee_type/)
  })
})
