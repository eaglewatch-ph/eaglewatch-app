// scripts/__tests__/roster-import-backfill-copy.test.ts
// The pgTAP file runs a COPY of the migration's backfill statements (a .sql test cannot read the migration file). This pins the
// copy to the original so the test cannot keep passing against a backfill the migration no longer contains.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const MIGRATION = readFileSync('supabase/migrations/20261103140000_deployment_stats_import_spread.sql', 'utf8')
const PGTAP = readFileSync('supabase/tests/deployment_stats_import_spread.test.sql', 'utf8')

function backfillBlock(sql: string): string {
  const start = sql.indexOf('-- >>> backfill')
  const end = sql.indexOf('-- <<< backfill')
  expect(start, 'start marker').toBeGreaterThan(-1)
  expect(end, 'end marker').toBeGreaterThan(start)
  // drop the marker line itself (its text differs by design) and compare the SQL with whitespace collapsed
  return sql
    .slice(sql.indexOf('\n', start) + 1, end)
    .replace(/\s+/g, ' ')
    .trim()
}

describe('roster-import backfill: migration ⇔ pgTAP copy', () => {
  it('the pgTAP file runs exactly the migration backfill statements', () => {
    const original = backfillBlock(MIGRATION)
    expect(original).toContain('INSERT INTO public.roster_import_runs')
    expect(original).toContain('INSERT INTO public.roster_import_movements')
    expect(backfillBlock(PGTAP)).toBe(original)
  })
})
