// lib/doc201/__tests__/renewal-field-body-parity.test.ts
//
// Migration 20261104180000 does two things this test pins by text:
//   1. doc201_is_renewal (the PostgREST computed field the Renewed lists filter on) carries the SAME predicate as the hand-renewal
//      arm of 20261104153000 (the expired-history reconstruction), so the list and the reconstruction cannot drift apart.
//   2. It re-creates doc201_manual_record_write (20261103120000). A re-typed body silently drops whatever the live function had
//      (the 20260825 trap), so the new body must equal the old one with exactly TWO enumerated additions applied: the type-change
//      marker guard in the UPDATE's WHERE and the nudge-cooldown reset in its SET.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const NEW_MIGRATION = read('20261104180000_doc201_renewal_field_and_type_guard.sql')
const RENEWALS_MIGRATION = read('20261104153000_doc201_manual_edit_renewals.sql')
const OLD_WRITER_MIGRATION = read('20261103120000_doc201_manual_record_write.sql')

/** The whole `CREATE OR REPLACE FUNCTION <header>` ... `$$;` statement, attribute lines included. */
function functionStatement(sql: string, header: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${header}`)
  expect(start, `CREATE OR REPLACE FUNCTION ${header} not found`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start)
  expect(end, `end of ${header} not found`).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}

const squash = (s: string) => s.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1

describe('20261104180000 doc201_is_renewal', () => {
  const stmt = functionStatement(NEW_MIGRATION, 'public.doc201_is_renewal(')

  it('its predicate is the hand-renewal arm of 20261104153000 (alias ev -> e), wrapped in COALESCE(..., false)', () => {
    // the arm as written in doc201_expired_counts_asof: (ev.kind = 'renewed' OR (ev.kind = 'manual_edit' AND ... ))
    const m = /\(ev\.kind = 'renewed' OR \(ev\.kind = 'manual_edit'[\s\S]*?::date\)\)/.exec(RENEWALS_MIGRATION)
    expect(m, 'hand-renewal arm not found in 20261104153000').not.toBeNull()
    const arm = squash(m![0].replace(/\bev\./g, 'e.'))
    expect(arm).toContain("e.old_expiry < (e.created_at AT TIME ZONE 'Asia/Manila')::date")
    expect(arm).toContain("e.new_expiry >= (e.created_at AT TIME ZONE 'Asia/Manila')::date")

    const body = squash(stmt.slice(stmt.indexOf('AS $$') + 'AS $$'.length, stmt.lastIndexOf('$$')))
    expect(body).toBe(`SELECT COALESCE(${arm.slice(1, -1)}, false)`)
  })

  it('both hand-renewal arms of 20261104153000 (as-of and backlog) are the same predicate', () => {
    const arms = [...RENEWALS_MIGRATION.matchAll(/\(ev\.kind = 'renewed' OR \(ev\.kind = 'manual_edit'[\s\S]*?::date\)\)/g)].map((m) => squash(m[0]))
    expect(arms.length).toBeGreaterThanOrEqual(2)
    for (const a of arms) expect(a).toBe(arms[0])
  })

  it('has the computed-field shape and attributes: one row argument, boolean, sql, STABLE, INVOKER, pinned search_path, not STRICT', () => {
    expect(stmt.startsWith('CREATE OR REPLACE FUNCTION public.doc201_is_renewal(e public.employee_document_events)')).toBe(true)
    expect(stmt).toContain('RETURNS boolean')
    expect(stmt).toContain('LANGUAGE sql')
    expect(stmt).toMatch(/\nSTABLE\n/)
    expect(stmt).toContain('SET search_path = pg_catalog, public')
    expect(stmt).not.toMatch(/\bSTRICT\b|RETURNS NULL ON NULL INPUT|SECURITY DEFINER|IMMUTABLE/)
  })

  it('is born closed: PUBLIC and anon revoked, authenticated + service_role granted', () => {
    const sig = 'public.doc201_is_renewal(public.employee_document_events)'
    expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon;`)
    expect(NEW_MIGRATION).toContain(`GRANT EXECUTE ON FUNCTION ${sig} TO authenticated, service_role;`)
  })
})

describe('20261104180000 doc201_manual_record_write: the old body plus exactly two additions', () => {
  const HEADER = 'public.doc201_manual_record_write('
  const oldStmt = functionStatement(OLD_WRITER_MIGRATION, HEADER)
  const newStmt = functionStatement(NEW_MIGRATION, HEADER)

  // [old text, new text]; each old text must occur exactly once in the old body, so nothing else can drift.
  const replacements: Array<[string, string]> = [
    // (i) the type-change marker guard in the UPDATE's WHERE
    [
      `       AND r.expiry_date IS NOT DISTINCT FROM v_b_exp\n`,
      `       AND r.expiry_date IS NOT DISTINCT FROM v_b_exp\n` +
        `       AND (r.document_type_id = (v_row->>'document_type_id')::uuid OR r.pending_renewal_id IS NULL)\n`,
    ],
    // (ii) a type change restarts the guard-nudge cooldown (the CASE reads the pre-update row)
    [
      `           updated_by          = (v_row->>'updated_by')::uuid,\n`,
      `           guard_last_nudged_at = CASE WHEN r.document_type_id IS DISTINCT FROM (v_row->>'document_type_id')::uuid\n` +
        `                                       THEN NULL ELSE r.guard_last_nudged_at END,\n` +
        `           updated_by          = (v_row->>'updated_by')::uuid,\n`,
    ],
  ]

  it('equals the old body with exactly the two additions applied (attribute lines included)', () => {
    let expected = oldStmt
    for (const [from, to] of replacements) {
      expect(occurrences(oldStmt, from), `anchor not unique in the old body: ${from}`).toBe(1)
      expected = expected.replace(from, () => to)
    }
    expect(newStmt).not.toBe(oldStmt)
    expect(newStmt).toBe(expected)
  })

  it('carries every attribute of the old function', () => {
    for (const line of ['VOLATILE', 'SECURITY DEFINER', 'SET search_path = public', "SET lock_timeout = '10s'", "SET statement_timeout = '30s'"]) {
      expect(newStmt, line).toContain(`\n${line}\n`)
    }
  })

  it('keeps the service-role-only grants and a comment that describes the guard and the nudge reset', () => {
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;')
    const comment = /COMMENT ON FUNCTION public\.doc201_manual_record_write\(jsonb\) IS([\s\S]*?);\n/.exec(NEW_MIGRATION)
    expect(comment, 'COMMENT not found').not.toBeNull()
    expect(comment![1]).toContain('Marker guard (20261104180000)')
    expect(comment![1]).toContain('guard_last_nudged_at')
  })

  it('the arm script payload markers wrap exactly the writer statement, comment and grants', () => {
    const payload = /-- BEGIN doc201-type-change-guard\n([\s\S]*?)\n-- END doc201-type-change-guard/.exec(NEW_MIGRATION)
    expect(payload, 'payload markers not found').not.toBeNull()
    expect(payload![1].startsWith('CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(')).toBe(true)
    expect(payload![1]).not.toContain('doc201_is_renewal')
  })
})
