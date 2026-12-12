// lib/deployment-stats/reseed-duplicate-ignores-cancelled-body-parity.test.ts
//
// Migration 20270109100100 re-creates public._reseed_employees_run (a ~1,240-line function) only to add `AND r.review_status NOT IN ('cancelled',
// 'withdrawn')` to the import's two duplicate checks (#1753). A re-typed body silently drops whatever the live function has, so the new statement must be
// the 20270105110000 statement plus ONLY those two lines. This test removes them and demands the old statement back, byte for byte; it also pins the md5
// the production pre-check compares against, the rollback `sed` range and the ACL (mechanism of reseed-protect-confirmed-body-parity.test.ts).
// Failure caught: a hunk anchored on the wrong check, a lost UPDATE block / licence statement, an ACL or SET clause dropped by the re-creation.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const OLD_NAME = '20270105110000_reseed_licence_blocked_distinct.sql'
const NEW_NAME = '20270109100100_reseed_duplicate_ignores_cancelled.sql'
const OLD_MIGRATION = read(OLD_NAME)
const NEW_MIGRATION = read(NEW_NAME)

const FN_HEADER = 'CREATE OR REPLACE FUNCTION public._reseed_employees_run('
const OPEN_TAG = 'AS $function$'
const CLOSE_TAG = '\n$function$;\n'
const SIG = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'

function functionStatement(sql: string): string {
  const start = sql.indexOf(FN_HEADER)
  expect(start, 'CREATE OR REPLACE FUNCTION public._reseed_employees_run( not found').toBeGreaterThanOrEqual(0)
  expect(sql.indexOf(FN_HEADER, start + 1), 'the function is created twice in one file').toBe(-1)
  const end = sql.indexOf(CLOSE_TAG, start)
  expect(end, 'closing dollar-quote line not found').toBeGreaterThan(start)
  return sql.slice(start, end + CLOSE_TAG.length)
}
function functionBody(stmt: string): string {
  const open = stmt.indexOf(OPEN_TAG)
  expect(open).toBeGreaterThanOrEqual(0)
  return stmt.slice(open + OPEN_TAG.length, stmt.lastIndexOf('$function$'))
}
const md5 = (s: string) => createHash('md5').update(s).digest('hex')
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1
const lineNumber = (sql: string, needle: string) => sql.slice(0, sql.indexOf(needle)).split('\n').length
function swap(stmt: string, from: string, to: string, label: string): string {
  expect(occurrences(stmt, from), `${label}: the added text must occur exactly once`).toBe(1)
  return stmt.replace(from, () => to)
}

const OLD_STMT = functionStatement(OLD_MIGRATION)
const NEW_STMT = functionStatement(NEW_MIGRATION)

// The two hunks as the NEW statement carries them (the dry-run LATERAL lookup, then the apply NOT EXISTS).
const DRY_OLD = '      AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL\n    LIMIT 1\n'
const DRY_NEW = "      AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL\n      AND r.review_status NOT IN ('cancelled', 'withdrawn')\n    LIMIT 1\n"
const APPLY_OLD = '            AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL\n        )\n'
const APPLY_NEW = "            AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL\n            AND r.review_status NOT IN ('cancelled', 'withdrawn')\n        )\n"

describe('20270109100100 _reseed_employees_run: the 20270105110000 body plus the two duplicate-check filters only', () => {
  it('is the old statement byte for byte once the two added lines are removed (every counter, UPDATE block, the licence list and the SET clauses untouched)', () => {
    expect(NEW_STMT).not.toBe(OLD_STMT)
    const back = swap(swap(NEW_STMT, DRY_NEW, DRY_OLD, 'dry-run check'), APPLY_NEW, APPLY_OLD, 'apply check')
    expect(back).toBe(OLD_STMT)
    expect(occurrences(NEW_STMT, "r.review_status NOT IN ('cancelled', 'withdrawn')")).toBe(2)
  })

  it('the import keeps its own match key (guard + type + date, no detachment) in both checks', () => {
    for (const filter of ["AND r.review_status NOT IN ('cancelled', 'withdrawn')"]) {
      for (const at of [...NEW_STMT.matchAll(new RegExp(filter.replace(/[()]/g, '\\$&'), 'g'))].map((m) => m.index!)) {
        const window = NEW_STMT.slice(NEW_STMT.lastIndexOf('SELECT', at), at)
        expect(window).toContain('r.guard_id = t.employee_id AND r.movement_type = t.new_status')
        expect(window).not.toContain('detachment_id')
      }
    }
  })

  it('the migration header records the md5 of the body it replaces, computed here from the old file, with "mismatch = STOP"', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf(FN_HEADER))
    const oldMd5 = md5(functionBody(OLD_STMT))
    expect(oldMd5).toBe('cd12c8f536e462c347235e7584802b94')
    expect(header).toContain(`must equal ${oldMd5}`)
    expect(header).toMatch(/mismatch = STOP/)
    expect(header).toContain('Apply when no import is running')
  })

  it('the header ROLLBACK range is the old CREATE statement through its GRANT, exactly', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf(FN_HEADER))
    const lines = OLD_MIGRATION.split('\n')
    const first = lineNumber(OLD_MIGRATION, FN_HEADER)
    const last = lines.findIndex((l) => l.startsWith('GRANT EXECUTE ON FUNCTION public._reseed_employees_run(')) + 1
    expect(header).toContain(`sed -n '${first},${last}p' supabase/migrations/${OLD_NAME}`)
  })

  it('keeps the SET clauses and the service-role-only ACL, and drops nothing', () => {
    const attrs = (stmt: string) => stmt.slice(stmt.indexOf('\n'), stmt.indexOf(OPEN_TAG) + OPEN_TAG.length)
    expect(attrs(NEW_STMT)).toBe(attrs(OLD_STMT))
    expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${SIG} FROM PUBLIC, anon, authenticated, service_role;`)
    const grants = NEW_MIGRATION.split('\n').filter((l) => /^\s*GRANT\b/i.test(l) && l.includes('_reseed_employees_run'))
    expect(grants).toEqual([`GRANT EXECUTE ON FUNCTION ${SIG} TO service_role;`])
    expect(NEW_MIGRATION).not.toMatch(/\bDROP FUNCTION\b/)
  })
})
