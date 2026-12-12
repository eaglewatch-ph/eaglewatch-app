// lib/experience/undated-exit-parity.test.ts
// The "this exit has no real date" rule exists in two languages: TS
// (constants.ts, used by the Experience loader + drain recalibration) and SQL
// (migration 20260727170000, used by get_experience_snapshot). Nothing in the
// type system ties them together, so this test parses the migration and
// asserts the two halves still agree — edit one, this fails until you edit
// the other.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { EXIT_BACKFILL_DATE, EXIT_BACKFILL_SOURCE } from './constants'

const MIGRATION = join(
  process.cwd(), 'supabase/migrations/20260727170000_undated_exit_single_source.sql',
)

describe('undated-exit rule: TS ↔ SQL parity', () => {
  const sql = readFileSync(MIGRATION, 'utf8')

  it('exit_backfill_date() returns the same date as EXIT_BACKFILL_DATE', () => {
    const m = sql.match(/CREATE OR REPLACE FUNCTION public\.exit_backfill_date[\s\S]*?SELECT DATE '(\d{4}-\d{2}-\d{2})'/)
    expect(m, 'could not find exit_backfill_date() body in the migration').toBeTruthy()
    expect(m![1]).toBe(EXIT_BACKFILL_DATE)
  })

  it('is_undated_exit() pins the same source as EXIT_BACKFILL_SOURCE', () => {
    const m = sql.match(/CREATE OR REPLACE FUNCTION public\.is_undated_exit[\s\S]*?p_source = '([a-z_]+)'/)
    expect(m, 'could not find is_undated_exit() body in the migration').toBeTruthy()
    expect(m![1]).toBe(EXIT_BACKFILL_SOURCE)
  })

  it('get_experience_snapshot uses the shared helper, not a hardcoded date', () => {
    const fn = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.get_experience_snapshot'))
    expect(fn).toContain('public.is_undated_exit(e.end_date, e.source)')
    // The literal must appear ONLY in exit_backfill_date() — never inline.
    expect(fn).not.toContain(EXIT_BACKFILL_DATE)
  })
})
