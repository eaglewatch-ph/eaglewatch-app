// lib/deployment-stats/reseed-stamps-after-lock-body-parity.test.ts
//
// Migration 20261108120100 (PR 4 / #1623, plan section 3c) re-creates public._reseed_employees_run(jsonb, boolean), a ~900-line
// function that went through five review rounds in PR 3 (20261105120100). A re-typed body silently drops whatever the live function
// had (the 20260825 trap), so the new body must equal 20261105120100's with EXACTLY the four planned hunks applied:
//   1. DECLARE v_flip_at
//   2. v_flip_at := clock_timestamp() after the last employees UPDATE / INSERT, and the rewrite of this transaction's own audit rows
//   3. the out-movement INSERT carries created_at / reviewed_at = v_flip_at
//   4. the return loop selects the chunk's flips by v_flip_at and files each return with it
// It also pins the md5 of the OLD body that the production hard pre-check compares against (docs/brainstorms plan section 7 step 2).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const OLD_MIGRATION = read('20261105120100_reseed_files_returns.sql')
const NEW_MIGRATION = read('20261108120100_reseed_stamps_after_lock.sql')

const FN_HEADER = 'CREATE OR REPLACE FUNCTION public._reseed_employees_run('
const OPEN_TAG = 'AS $function$'
const CLOSE_TAG = '\n$function$;\n'

/** The whole `CREATE OR REPLACE FUNCTION ...` statement, attribute lines and both dollar-quote tags included. */
function functionStatement(sql: string): string {
  const start = sql.indexOf(FN_HEADER)
  expect(start, 'CREATE OR REPLACE FUNCTION public._reseed_employees_run( not found').toBeGreaterThanOrEqual(0)
  expect(sql.indexOf(FN_HEADER, start + 1), 'the function is created twice in one file').toBe(-1)
  const end = sql.indexOf(CLOSE_TAG, start)
  expect(end, 'closing dollar-quote line not found').toBeGreaterThan(start)
  return sql.slice(start, end + CLOSE_TAG.length)
}

/** The text between the opening and closing dollar-quote tags: what pg_proc.prosrc holds. */
function functionBody(stmt: string): string {
  const open = stmt.indexOf(OPEN_TAG)
  expect(open, 'opening dollar-quote tag not found').toBeGreaterThanOrEqual(0)
  const close = stmt.lastIndexOf('$function$')
  expect(close).toBeGreaterThan(open)
  return stmt.slice(open + OPEN_TAG.length, close)
}

// built from a constant: the employees column-read guard (scripts/check-employees-column-reads) treats a literal table name followed by a parenthesis as a PostgREST embed
const EMP_TABLE = ['public', 'employees'].join('.')
const md5 = (s: string) => createHash('md5').update(s).digest('hex')
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1

const OLD_STMT = functionStatement(OLD_MIGRATION)
const NEW_STMT = functionStatement(NEW_MIGRATION)

/** md5(prosrc) of the PR 3 body, as read from production on 2026-11-06 and as hard pre-checked again at apply time. */
const PROD_PR3_BODY_MD5 = '21e945e68f8509f1ec8e7a8a20d90fbe'

// [hunk, old text, new text]; each old text must occur exactly once in the old statement, so nothing else can drift.
const replacements: Array<[number, string, string]> = [
  // ---- hunk 1: the variable
  [
    1,
    `  v_ret        record;\nBEGIN\n`,
    `  v_ret        record;\n` +
      `  -- Import stamp (20261108120100): one moment taken AFTER the employees UPDATEs hold their row locks (apply only); see the\n` +
      `  -- block before "File the movements".\n` +
      `  v_flip_at    timestamptz;\n` +
      `BEGIN\n`,
  ],
  // ---- hunk 2: take the stamp after the locks and move this transaction's own flip audit rows onto it
  [
    2,
    `    -- File the movements. Runs AFTER the employees UPDATE branches, so the\n`,
    `    -- Stamp after the lock (20261108120100). Every employees UPDATE above row-locks the guards it touched until this\n` +
      `    -- transaction ends, so a moment taken NOW is later than the commit of any writer that reached a guard first, and a writer\n` +
      `    -- that comes after waits for our commit and then sees the changed status. now() is the transaction START: a filing that\n` +
      `    -- began after it and committed before our UPDATE reached its guard would otherwise carry a LATER stamp than our flip, and\n` +
      `    -- the statistics (which order a flip against its neighbours by these stamps) would lose a movement_in. So the flips, the\n` +
      `    -- out-movements and the returns of this chunk all carry v_flip_at. The status trigger stamped this transaction's own\n` +
      `    -- audit rows changed_at = now(); they are still uncommitted, so no other session ever sees that value. They are the only\n` +
      `    -- rows of the chunk with no actor (the return loop below used to select them the same way).\n` +
      `    v_flip_at := clock_timestamp();\n` +
      `    UPDATE public.employees_status_audit a\n` +
      `       SET changed_at = v_flip_at\n` +
      `     WHERE a.changed_at = now()\n` +
      `       AND a.changed_by IS NULL\n` +
      `       AND a.employee_id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL);\n` +
      `\n` +
      `    -- File the movements. Runs AFTER the employees UPDATE branches, so the\n`,
  ],
  // ---- hunk 3: the out-movement INSERT carries the stamp (created_at, reviewed_at)
  [
    3,
    `        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,\n` +
      `        prior_status, prior_detachment_id, notes\n` +
      `      )\n` +
      `      SELECT t.employee_id, t.new_status, t.new_det, t.eff_date,\n` +
      `             v_system_actor, 'acknowledged', v_system_actor, now(), true,\n`,
    `        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,\n` +
      `        prior_status, prior_detachment_id, notes, created_at\n` +
      `      )\n` +
      `      SELECT t.employee_id, t.new_status, t.new_det, t.eff_date,\n` +
      `             v_system_actor, 'acknowledged', v_system_actor, v_flip_at, true,\n`,
  ],
  [
    3,
    `                       ELSE '; sheet carries no dates, effective date = reseed run date' END\n` + `      FROM _movement_targets t\n`,
    `                       ELSE '; sheet carries no dates, effective date = reseed run date' END,\n` +
      `             v_flip_at\n` +
      `      FROM _movement_targets t\n`,
  ],
  // ---- hunk 4: the return loop selects the chunk's flips by the stamp and files each return with it
  [
    4,
    `    -- (employees_status_audit: changed_at = now(), no actor, off an out-status onto on_duty / borrowed, for a guard of this\n`,
    `    -- (employees_status_audit: changed_at = v_flip_at, no actor, off an out-status onto on_duty / borrowed, for a guard of this\n`,
  ],
  [
    4,
    `    -- second call in one transaction from filing a flip twice (the unique status_audit_id would raise); across transactions\n` +
      `    -- changed_at = now() already isolates the chunk.\n`,
    `    -- second call in one transaction from filing a flip twice (the unique status_audit_id would raise); v_flip_at, a moment\n` +
      `    -- taken inside this call, already isolates the chunk from every other call and transaction.\n`,
  ],
  [4, `       WHERE a.changed_at = now()\n         AND a.changed_by IS NULL\n`, `       WHERE a.changed_at = v_flip_at\n         AND a.changed_by IS NULL\n`],
  [
    4,
    `        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,\n` +
      `        prior_status, prior_detachment_id, notes\n` +
      `      ) VALUES (\n`,
    `        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,\n` +
      `        prior_status, prior_detachment_id, notes, created_at\n` +
      `      ) VALUES (\n`,
  ],
  [
    4,
    `        v_system_actor, 'acknowledged', v_system_actor, now(), true,\n        v_ret.old_status, v_ret.prior_det,\n`,
    `        v_system_actor, 'acknowledged', v_system_actor, v_flip_at, true,\n        v_ret.old_status, v_ret.prior_det,\n`,
  ],
  [
    4,
    `          || '; sheet carries no dates, effective date = reseed run date'\n      );\n`,
    `          || '; sheet carries no dates, effective date = reseed run date',\n        v_flip_at\n      );\n`,
  ],
]

describe('the PR 3 body (20261105120100) that production holds', () => {
  it('has the md5 the hard pre-check compares against (text between AS $function$ and $function$)', () => {
    expect(md5(functionBody(OLD_STMT))).toBe(PROD_PR3_BODY_MD5)
  })

  it('the migration header records that same md5 and the mismatch = STOP rule', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf(FN_HEADER))
    expect(header).toContain(PROD_PR3_BODY_MD5)
    expect(header).toMatch(/mismatch = STOP/)
    expect(header).toMatch(/ROLLBACK/)
    expect(header).toContain('20261105120100')
  })
})

describe('20261108120100 _reseed_employees_run: the PR 3 body plus exactly the four planned hunks', () => {
  it('every hunk 1-4 is present in the replacement list and every anchor is unique in the old statement', () => {
    expect([...new Set(replacements.map(([h]) => h))].sort()).toEqual([1, 2, 3, 4])
    for (const [, from] of replacements) {
      expect(occurrences(OLD_STMT, from), `anchor not unique in the old body: ${from}`).toBe(1)
    }
  })

  it('equals the old statement with exactly those replacements applied (attribute lines included)', () => {
    let expected = OLD_STMT
    for (const [, from, to] of replacements) expected = expected.replace(from, () => to)
    expect(NEW_STMT).not.toBe(OLD_STMT)
    expect(NEW_STMT).toBe(expected)
  })

  it('carries the function signature and every attribute of the old function (SET clauses: hard rule h33)', () => {
    const attrs = (stmt: string) => stmt.slice(0, stmt.indexOf(OPEN_TAG) + OPEN_TAG.length)
    expect(attrs(NEW_STMT)).toBe(attrs(OLD_STMT))
    for (const line of [' SECURITY DEFINER', " SET search_path TO 'public'", " SET statement_timeout TO '600s'", ' LANGUAGE plpgsql', ' RETURNS jsonb']) {
      expect(NEW_STMT, line).toContain(`\n${line}\n`)
    }
  })

  it('keeps the service-role-only ACL: REVOKE from PUBLIC, anon, authenticated; GRANT to service_role only', () => {
    expect(NEW_MIGRATION).toContain('REVOKE EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toMatch(/GRANT\s+EXECUTE ON FUNCTION public\._reseed_employees_run\(jsonb, boolean\) TO service_role;/)
    const grants = NEW_MIGRATION.split('\n').filter((l) => /^\s*GRANT\b/i.test(l))
    expect(grants).toHaveLength(1)
    expect(grants[0]).not.toMatch(/\b(anon|authenticated|PUBLIC)\b/) // PUBLIC is the pseudo-role, upper case; the schema is lower case
    expect(grants[0]).toMatch(/TO service_role;$/)
  })

  it('takes the stamp once, with clock_timestamp(), AFTER the last employees status write and BEFORE any filing', () => {
    const body = functionBody(NEW_STMT)
    expect(occurrences(body, 'clock_timestamp()')).toBe(1)
    expect(occurrences(body, 'v_flip_at := clock_timestamp();')).toBe(1)
    const stamp = body.indexOf('v_flip_at := clock_timestamp();')
    expect(stamp).toBeGreaterThan(body.indexOf('IF p_apply THEN\n    UPDATE public.employees e SET'))
    // before the movement filing and the return loop
    expect(stamp).toBeLessThan(body.indexOf('INSERT INTO public.guard_movement_reports'))
    expect(stamp).toBeLessThan(body.indexOf('FOR v_ret IN'))
    // every employees INSERT and every employees UPDATE that can set the status comes BEFORE the stamp
    const before = body.slice(0, stamp)
    const after = body.slice(stamp)
    expect(occurrences(before, `INSERT INTO ${EMP_TABLE} (`)).toBe(1)
    expect(occurrences(after, `INSERT INTO ${EMP_TABLE} (`)).toBe(0)
    const statusWrites = (s: string) => [...s.matchAll(/UPDATE public\.employees e\s+SET\s+(?:guard_code\s+= i\.guard_code,\s+)?status\s+= COALESCE\(i\.status, e\.status\)/g)].length
    expect(statusWrites(before)).toBe(3)
    expect(statusWrites(after)).toBe(0)
    // the only employees UPDATE left after the stamp rewrites previous_guard_codes (no status write, so no audit row)
    const afterUpdates = [...after.matchAll(/UPDATE public\.employees e\s+SET\s+(\w+)/g)].map((m) => m[1])
    expect(afterUpdates).toEqual(['previous_guard_codes'])
  })

  it('leaves no unstamped filing: outside comments, now() appears only in v_run_date and the audit-row selector of hunk 2', () => {
    const code = functionBody(NEW_STMT)
      .split('\n')
      .filter((l) => !/^\s*--/.test(l))
    const nowLines = code.filter((l) => l.includes('now()')).map((l) => l.trim())
    expect(nowLines).toEqual(["v_run_date     date   := (now() AT TIME ZONE 'Asia/Manila')::date;", 'WHERE a.changed_at = now()'])
  })

  it('stamps the three writers with v_flip_at: the audit rewrite, the out-movement INSERT and the return INSERT', () => {
    const body = functionBody(NEW_STMT)
    expect(body).toContain('SET changed_at = v_flip_at')
    expect(body).toContain('WHERE a.changed_at = v_flip_at')
    expect(occurrences(body, 'prior_status, prior_detachment_id, notes, created_at')).toBe(2)
    expect(occurrences(body, "v_system_actor, 'acknowledged', v_system_actor, v_flip_at, true,")).toBe(2)
    expect(occurrences(body, 'v_flip_at\n      FROM _movement_targets t')).toBe(1)
    expect(occurrences(body, 'v_flip_at\n      );')).toBe(1)
  })
})
