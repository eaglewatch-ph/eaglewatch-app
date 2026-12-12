// lib/dtr/prescribed-hours-ignores-shift.test.ts
//
// `prescribed_hours_for_shift` lives only in SQL, and it used to pick the IDOF
// row by the VESTIGIAL label `idof_entries.shift`. The IDOF form stamps 'day'
// on every row that carries both DS and NS counts
// (app/dashboard/admin/clients/detachments/[id]/idofs/actions.ts:
//   const legacyShift = nsTotal > 0 && dsTotal === 0 ? 'night' : 'day'),
// so a night-shift lookup skipped every dual-shift row, returned NULL, and the
// DTR extension/undertime rules were never evaluated for that shift.
// 20261005130000 reads the count columns instead — the same fix 20260918140000
// made to its SQL twin idof_authorized_permanent (and
// authorizedGdsForDate has never touched `shift`; see duty-utils.test.ts).
//
// Behaviour is proven by scripts/sql-arms/20261005130000-*.mjs against a real
// Postgres. This test is the cheap static half that runs on every PR: whatever
// migration LAST defines the function must not reintroduce a label predicate.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const DIR = join(process.cwd(), 'supabase/migrations')
const DEF = /CREATE OR REPLACE FUNCTION public\.prescribed_hours_for_shift\s*\(/i

/** Drop `--` comments so prose that NAMES e.shift cannot trip (or satisfy) a check. */
const stripComments = (sql: string) => sql.replace(/--[^\n]*/g, '')

function latestDefinition(): { file: string; sql: string; body: string } {
  const files = readdirSync(DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .filter((f) => DEF.test(readFileSync(join(DIR, f), 'utf8')))
  expect(files.length, 'no migration defines prescribed_hours_for_shift').toBeGreaterThan(0)
  const file = files[files.length - 1]
  const sql = stripComments(readFileSync(join(DIR, file), 'utf8'))
  const start = sql.search(DEF)
  // Body runs to the next top-level statement terminator after the dollar-quote closes.
  const m = /\$(\w*)\$[\s\S]*?\$\1\$/.exec(sql.slice(start))
  expect(m, `${file}: no dollar-quoted body found`).not.toBeNull()
  return { file, sql, body: m![0] }
}

describe('prescribed_hours_for_shift — latest definition ignores the vestigial shift label', () => {
  const { file, sql, body } = latestDefinition()

  it('is defined by the label-free migration (not a later one that regressed it)', () => {
    expect(file).toBe('20261005130000_prescribed_hours_ignores_shift_label.sql')
  })

  it('never filters on idof_entries.shift', () => {
    expect(body).not.toMatch(/\be\.shift\b/)
    expect(body).not.toMatch(/(?<![\w.])shift\s*(=|<>|!=|IN\b)/i)
  })

  it('selects the row by the DS / NS count columns it carries', () => {
    for (const day of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
      expect(body).toContain(`e.${day}_ds_count`)
      expect(body).toContain(`e.${day}_ns_count`)
    }
    expect(body).toMatch(/p_shift = 'DS'/)
    expect(body).toMatch(/p_shift = 'NS'/)
  })

  it('keeps the NULL shift wildcard, the increase/permanent filter and the ordering', () => {
    expect(body).toContain('p_shift IS NULL')
    expect(body).toContain("e.request_type = 'increase'")
    expect(body).toContain("e.post_type = 'permanent'")
    expect(body).toContain('ORDER BY e.start_date DESC NULLS LAST')
    expect(body).toMatch(/LIMIT 1\s*;/)
  })

  it('restates the SET search_path (CREATE OR REPLACE replaces proconfig wholesale)', () => {
    expect(sql).toMatch(/SET search_path TO 'public', 'extensions', 'pg_temp'/)
  })

  it('restates the live grants: authenticated + service_role, PUBLIC and anon closed', () => {
    expect(sql).toMatch(
      /REVOKE EXECUTE ON FUNCTION public\.prescribed_hours_for_shift\(uuid, date, text\) FROM PUBLIC, anon/,
    )
    expect(sql).toMatch(
      /GRANT\s+EXECUTE ON FUNCTION public\.prescribed_hours_for_shift\(uuid, date, text\) TO authenticated, service_role/,
    )
  })
})
