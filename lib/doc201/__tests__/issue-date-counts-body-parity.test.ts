// lib/doc201/__tests__/issue-date-counts-body-parity.test.ts
//
// Migration 20261108140200 re-creates doc201_expired_counts_asof and doc201_expired_backlog_by_detachment so the doc_counts arm (the seven
// non-LESC record types) reads COALESCE(ev.new_issue_date, new_expiry - default_validity_months), like the LESC arm already did. A re-typed
// body silently drops whatever the live function accumulated (the 20260825 trap), so each new body must equal the CURRENT one
// (20261107140000) with exactly ONE enumerated replacement; attributes, comment shape and the explicit grants are carried.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const NEW_NAME = '20261108140200_doc201_expired_counts_issue_date.sql'
const NEW_MIGRATION = read(NEW_NAME)
const PREV = read('20261107140000_doc201_license_followups.sql')

/** The whole `CREATE OR REPLACE FUNCTION public.<name>(` ... `$$;` statement, header and attribute lines included. */
function functionStatement(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `CREATE OR REPLACE FUNCTION public.${name} not found`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start)
  expect(end, `end of ${name} body not found`).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1

/** [function, the old predicate lines of its doc_counts arm, the new ones]. */
const CASES = [
  {
    name: 'doc201_expired_counts_asof',
    sig: 'date, uuid',
    oldPredicate:
      '            AND (ev.new_expiry - make_interval(months => dt.default_validity_months))::date >= p_cutoff\n',
    newPredicate:
      '            AND COALESCE(ev.new_issue_date,\n' +
      '                         (ev.new_expiry - make_interval(months => dt.default_validity_months))::date) >= p_cutoff\n',
    attributes: ['LANGUAGE sql', 'STABLE', 'SECURITY INVOKER', 'SET search_path = public'],
  },
  {
    name: 'doc201_expired_backlog_by_detachment',
    sig: 'date, date',
    oldPredicate:
      '           AND (ev.new_expiry - make_interval(months => r.default_validity_months))::date >= c.cutoff\n',
    newPredicate:
      '           AND COALESCE(ev.new_issue_date,\n' +
      '                        (ev.new_expiry - make_interval(months => r.default_validity_months))::date) >= c.cutoff\n',
    attributes: ['LANGUAGE sql', 'STABLE', 'SET search_path = public'],
  },
]

describe('20261108140200: the seven record types read the event issue date', () => {
  for (const c of CASES) {
    it(`${c.name}: new === current body with exactly one enumerated replacement`, () => {
      const oldBody = functionStatement(PREV, c.name)
      const newBody = functionStatement(NEW_MIGRATION, c.name)
      expect(occurrences(oldBody, c.oldPredicate), 'the old predicate occurs once in the current body').toBe(1)
      expect(newBody).toBe(oldBody.replace(c.oldPredicate, () => c.newPredicate))
    })

    it(`${c.name}: every attribute line is carried`, () => {
      const head = functionStatement(NEW_MIGRATION, c.name).split('AS $$')[0]
      const prevHead = functionStatement(PREV, c.name).split('AS $$')[0]
      expect(head).toBe(prevHead)
      for (const a of c.attributes) expect(head, a).toContain(a)
    })

    it(`${c.name}: explicit grants (PUBLIC and anon revoked, authenticated + service_role allowed) and a comment naming the issue date`, () => {
      const sig = `public.${c.name}(${c.sig})`
      expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon;`)
      expect(NEW_MIGRATION).toContain(`GRANT EXECUTE ON FUNCTION ${sig} TO authenticated, service_role;`)
      const m = new RegExp(`COMMENT ON FUNCTION ${sig.replace(/[().]/g, '\\$&')} IS([\\s\\S]*?);\\n`).exec(NEW_MIGRATION)
      expect(m, sig).not.toBeNull()
      expect(m![1]).toContain('new_issue_date')
      expect(m![1]).toContain('seven')
    })
  }

  it('the LESC arm and every other CTE are untouched: the issue-date read appears exactly twice per function', () => {
    for (const c of CASES) {
      expect(occurrences(functionStatement(NEW_MIGRATION, c.name), 'COALESCE(ev.new_issue_date,'), c.name).toBe(2)
      expect(occurrences(functionStatement(PREV, c.name), 'COALESCE(ev.new_issue_date,'), c.name).toBe(1)
    }
  })

  it('the migration touches neither the freeze routine nor the snapshot tables', () => {
    const code = NEW_MIGRATION.split('\n').filter((l) => !l.startsWith('--')).join('\n')
    expect(code).not.toMatch(/doc201_freeze_expired_history|doc201_expired_history_snapshots|doc201_expired_history_months/)
    expect(occurrences(code, 'CREATE OR REPLACE FUNCTION')).toBe(2)
    expect(code).not.toMatch(/ALTER TABLE|CREATE TABLE|DROP /)
  })

  it('the header no longer claims NULL validity gives identical output for these types', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('CREATE OR REPLACE FUNCTION'))
    expect(header).toContain('no longer holds')
    expect(header).toContain('FROZEN MONTHS NEVER MOVE')
    expect(header).toContain('BACKOUT')
  })
})
