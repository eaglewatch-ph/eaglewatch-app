import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isServedInPeriod, type ClosedPeriod } from '@/lib/detachments/served-on'
import cases from '../__fixtures__/served-in-period-cases.json'

// The shared truth table of "is this store served on at least one day of the period" (PR 3b-1, B11). Two readers, one table:
//   - this file runs it against the TypeScript rule isServedInPeriod (the DMC add-guard action's check);
//   - supabase/tests/dmc_placeholder_closed_store.test.sql runs the SAME cases against public.dmc_store_served_in_period (the claim
//     RPC's backstop). The pgTAP file embeds the table between `served-in-period-json` markers; the last test here pins that the
//     embedded copy equals the JSON file, so the two can never drift apart.
type Case = {
  id: string
  status: string
  end_date: string | null
  closures: [string, string][]
  checks: { start: string; end: string; allowed: boolean }[]
}
const CASES = cases as Case[]

describe('isServedInPeriod: the shared truth table (same cases as supabase/tests/dmc_placeholder_closed_store.test.sql)', () => {
  for (const c of CASES) {
    it(c.id, () => {
      const d = { id: c.id, status: c.status, end_date: c.end_date }
      const closures: ClosedPeriod[] = c.closures.map(([from, to]) => ({ detachment_id: c.id, closed_from: from, closed_to: to }))
      for (const chk of c.checks) {
        expect(isServedInPeriod(d, closures, chk.start, chk.end), `${c.id} ${chk.start}..${chk.end}`).toBe(chk.allowed)
      }
    })
  }

  it('the pgTAP file embeds exactly this table (one table, two readers)', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/tests/dmc_placeholder_closed_store.test.sql'), 'utf8')
    const m = /-- served-in-period-json-begin\n[\s\S]*?\$json\$([\s\S]*?)\$json\$[\s\S]*?-- served-in-period-json-end/.exec(sql)
    expect(m, 'served-in-period-json markers present in the pgTAP file').not.toBeNull()
    expect(JSON.parse(m![1])).toEqual(cases)
  })

  it('covers every shape the plan names (so a deleted case cannot go unnoticed)', () => {
    const ids = CASES.map((c) => c.id)
    for (const need of [
      'ACTIVE_OPERATIONAL',
      'TERMINATED_STRADDLES_END_DATE',
      'TERMINATED_PERIOD_STARTS_AFTER_END_DATE',
      'END_DATE_EQUALS_PERIOD_START',
      'END_DATE_EQUALS_PERIOD_END',
      'PERIOD_WHOLLY_INSIDE_A_CLOSURE',
      'CLOSURE_COVERS_ONLY_PART_OF_THE_PERIOD',
      'UNDATED_TERMINATED',
    ]) {
      expect(ids).toContain(need)
    }
  })
})
