// lib/deployment-stats/reseed-transitions-uncapped-body-parity.test.ts
//
// Migration 20261126100000 re-creates public._reseed_employees_run(jsonb, boolean), a ~935-line function, only to drop the `LIMIT 40`
// of the statement that fills v_status_tr (the roster import's status_transitions report). A re-typed body silently drops whatever the
// live function had (the 20260825 trap), so the new statement must equal 20261108120100's with EXACTLY that one line removed.
// It also pins the md5 of the OLD body that the production hard pre-check compares against, computed here from 20261108120100.
// Migration 20261227100100 (expired-licence duty block, migration B) restates the function once more (the LATEST definition): the 20261126100000 statement
// plus the licence additions ONLY (the complete blocked list, the bulk grant and its deletion); the last describe pins that, and that the LIMIT 40 stays gone.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const OLD_NAME = '20261108120100_reseed_stamps_after_lock.sql'
const NEW_NAME = '20261126100000_reseed_transitions_uncapped.sql'
const OLD_MIGRATION = read(OLD_NAME)
const NEW_MIGRATION = read(NEW_NAME)
const LICENCE_NAME = '20261227100100_licence_posting_wired_paths.sql'
const LICENCE_MIGRATION = read(LICENCE_NAME)
// 20261231300000 (confirmed-details protection) restates it once more: its own file (reseed-protect-confirmed-body-parity.test.ts) pins that chain link.
const PROTECT_NAME = '20261231300000_reseed_protect_confirmed_details.sql'
// 20270105110000 (licence-blocked list counts a person once) restates it again: the same file pins that link.
const DISTINCT_NAME = '20270105110000_reseed_licence_blocked_distinct.sql'
// 20270109100100 (the import's duplicate checks ignore cancelled / withdrawn, #1753) restates it once more: lib/deployment-stats/reseed-duplicate-ignores-cancelled-body-parity.test.ts pins that link.
const DUPLICATE_FILTER_NAME = '20270109100100_reseed_duplicate_ignores_cancelled.sql'
const KEEPS_APP_STATUS_NAME = '20270117110500_reseed_keeps_newer_app_status.sql'
// 20270120100500 (a transfer the app made after the export day is kept, #2945) restates it once more: reseed-keeps-newer-app-status-body-parity.test.ts pins that link.
const APP_TRANSFER_NAME = '20270120100500_reseed_keeps_app_transfer.sql'
// 20270121150500 (a store merge's repoint is not an app transfer, #3078) restates it again: reseed-keeps-newer-app-status-body-parity.test.ts pins that link.
const STORE_MERGE_NAME = '20270121150500_store_merge_not_app_transfer.sql'
// 20270124100500 (duplicate old-site rows keep a confirmed value, #2587) restates it once more: reseed-keeps-newer-app-status-body-parity.test.ts pins that link.
const DUP_ROWS_NAME = '20270124100500_reseed_dup_rows_keep_confirmed.sql'
// 20270217100100 edits the live body IN PLACE (a DO block that rewrites prosrc: contact protection also reads employee_contact_confirmations); its CREATE is built at run time, so it is no restatement to pin.
const IN_PLACE_NAME = '20270217100100_reseed_link_confirmation_protects_contact.sql'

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

const md5 = (s: string) => createHash('md5').update(s).digest('hex')
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1
const lineNumber = (sql: string, needle: string) => sql.slice(0, sql.indexOf(needle)).split('\n').length

const OLD_STMT = functionStatement(OLD_MIGRATION)
const NEW_STMT = functionStatement(NEW_MIGRATION)
const LICENCE_STMT = functionStatement(LICENCE_MIGRATION)

// The one removed line, with the lines around it so the anchor is unique: the status-transition statement of the report.
const OLD_ANCHOR = '    GROUP BY e.status, i.status\n    ORDER BY count(*) DESC\n    LIMIT 40\n  ) s;\n'
const NEW_ANCHOR = '    GROUP BY e.status, i.status\n    ORDER BY count(*) DESC\n  ) s;\n'

describe('the body that production holds (20261108120100)', () => {
  it('the migration header records the md5 of that body, computed here from the file (text between AS $function$ and $function$)', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf(FN_HEADER))
    const oldMd5 = md5(functionBody(OLD_STMT))
    expect(oldMd5).toMatch(/^[0-9a-f]{32}$/)
    expect(header).toContain(`must equal ${oldMd5}`)
    expect(header).toMatch(/mismatch = STOP/)
    expect(header).toMatch(/ROLLBACK/)
    expect(header).toContain('20261108120100')
  })

  it('the header ROLLBACK line range is the old CREATE statement, exactly', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf(FN_HEADER))
    const first = lineNumber(OLD_MIGRATION, FN_HEADER)
    const last = first + OLD_STMT.replace(/\n$/, '').split('\n').length - 1
    expect(header).toContain(`sed -n '${first},${last}p' supabase/migrations/20261108120100_reseed_stamps_after_lock.sql`)
    expect(OLD_MIGRATION.split('\n')[last - 1]).toBe('$function$;')
  })
})

describe('20261126100000 _reseed_employees_run: the 20261108120100 body minus exactly the LIMIT 40 line', () => {
  it('20261108120100 is superseded only by 20261126100000, 20261227100100, 20261231300000 and 20270105110000: no other migration after it redefines _reseed_employees_run', () => {
    const others = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql') && f > OLD_NAME && f !== NEW_NAME && f !== LICENCE_NAME && f !== PROTECT_NAME && f !== DISTINCT_NAME && f !== DUPLICATE_FILTER_NAME && f !== KEEPS_APP_STATUS_NAME && f !== APP_TRANSFER_NAME && f !== STORE_MERGE_NAME && f !== DUP_ROWS_NAME && f !== IN_PLACE_NAME)
      .sort()
    for (const f of others) {
      expect(read(f).includes(FN_HEADER), `${f} redefines ${FN_HEADER}`).toBe(false)
    }
  })

  it('the removed anchor is unique in the old statement and the old statement has exactly one LIMIT 40', () => {
    expect(occurrences(OLD_STMT, OLD_ANCHOR)).toBe(1)
    expect(occurrences(OLD_STMT, 'LIMIT 40')).toBe(1)
  })

  it('equals the old statement with exactly that line removed (attribute lines included)', () => {
    const expected = OLD_STMT.replace(OLD_ANCHOR, () => NEW_ANCHOR)
    expect(NEW_STMT).not.toBe(OLD_STMT)
    expect(NEW_STMT).toBe(expected)
  })

  it('differs from the old statement by one line only (line diff)', () => {
    const o = OLD_STMT.split('\n')
    const n = NEW_STMT.split('\n')
    expect(n.length).toBe(o.length - 1)
    const at = o.findIndex((l, i) => l !== n[i])
    expect(o[at]).toBe('    LIMIT 40')
    expect(o.slice(at + 1)).toEqual(n.slice(at))
  })

  it('no LIMIT 40 is left, and the other LIMITs (the samples) are untouched', () => {
    expect(NEW_STMT).not.toContain('LIMIT 40')
    for (const lim of ['LIMIT 12', 'LIMIT 1']) expect(occurrences(NEW_STMT, lim)).toBe(occurrences(OLD_STMT, lim))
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
    expect(grants[0]).not.toMatch(/\b(anon|authenticated|PUBLIC)\b/)
    expect(grants[0]).toMatch(/TO service_role;$/)
  })
})

describe('20261227100100 _reseed_employees_run: the 20261126100000 body plus the licence additions only (the LATEST definition)', () => {
  /** Removes the whole lines from the one that contains `from` up to and including the one that contains `to` (the first match after it). */
  const dropLines = (stmt: string, from: string, to: string = from) => {
    const lines = stmt.split('\n')
    const a = lines.findIndex((l) => l.includes(from))
    expect(a, from).toBeGreaterThanOrEqual(0)
    const b = lines.findIndex((l, i) => i >= a && l.includes(to))
    expect(b, to).toBeGreaterThanOrEqual(a)
    return [...lines.slice(0, a), ...lines.slice(b + 1)].join('\n')
  }
  const withoutLicence = (stmt: string) => {
    let t = dropLines(stmt, 'expired-licence duty block (plan 2026-11-17)', 'v_lic_total   int := 0;')
    // the blocked-list statement (preceded by one blank line) and the bulk grant
    t = t.replace('\n  -- prospective on a dry run', () => '\n@@CUT@@  -- prospective on a dry run')
    t = dropLines(t, '@@CUT@@  -- prospective on a dry run', "WHERE x.v IN ('expired', 'missing');").replace('\n\n\n', () => '\n\n')
    t = dropLines(t, 'a bulk grant lets every row of THIS transaction', "licence_grant_internal('bulk'")
    t = dropLines(t, 'the last statement that writes status / store: the bulk grant ends here', "kind = 'bulk';").replace('\n\n\n    -- ── prior-code markers: mint', () => '\n\n    -- ── prior-code markers: mint')
    t = dropLines(t, "'licence_blocked_on_duty', v_lic_blocked,", "'licence_blocked_total', v_lic_total,")
    return t
  }

  it('is the 20261126100000 statement byte for byte once the licence additions are removed: the LIMIT 40 stays gone and nothing else changed', () => {
    expect(withoutLicence(LICENCE_STMT)).toBe(NEW_STMT)
    expect(LICENCE_STMT).not.toContain('LIMIT 40')
    for (const lim of ['LIMIT 12', 'LIMIT 1']) expect(occurrences(LICENCE_STMT, lim)).toBe(occurrences(OLD_STMT, lim))
  })

  it('carries the signature and every attribute of the previous function (SET clauses: hard rule h33) and the service-role-only ACL', () => {
    const attrs = (stmt: string) => stmt.slice(0, stmt.indexOf(OPEN_TAG) + OPEN_TAG.length)
    expect(attrs(LICENCE_STMT)).toBe(attrs(NEW_STMT))
    expect(LICENCE_MIGRATION).toContain('REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;')
    expect(LICENCE_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb,boolean) TO service_role;')
  })

  it('adds the complete blocked list (no LIMIT) to the result, the bulk grant before the first write and its deletion before the prior-code markers', () => {
    const body = functionBody(LICENCE_STMT)
    const select = body.slice(body.indexOf('-- prospective on a dry run'), body.indexOf("WHERE x.v IN ('expired', 'missing');"))
    expect(select).not.toMatch(/\bLIMIT\b/)
    expect(body).toContain("'licence_blocked_on_duty', v_lic_blocked,")
    expect(body).toContain("'licence_blocked_total', v_lic_total,")
    const grant = body.indexOf("PERFORM public.licence_grant_internal('bulk', NULL, NULL, NULL, '_reseed_employees_run');")
    const del = body.indexOf("DELETE FROM public.licence_posting_grants WHERE txid = txid_current() AND kind = 'bulk';")
    expect(grant).toBeGreaterThan(body.indexOf('IF p_apply THEN'))
    expect(grant).toBeLessThan(body.indexOf('UPDATE public.employees e SET'))
    expect(del).toBeGreaterThan(grant)
    expect(del).toBeLessThan(body.indexOf('prior-code markers: mint'))
  })

  // Failure caught (R1-B1): the list was read before the employee rows were locked, so an HR edit that made a reserve guard's licence expired while the
  // import waited on the row lock was posted under the bulk grant with no entry in the list (and no event row): the only record of what the grant let through.
  it('on apply, locks the matched employee rows (id order) BEFORE the blocked list is read', () => {
    const body = functionBody(LICENCE_STMT)
    const lock = body.indexOf('ORDER BY e.id FOR UPDATE;')
    const list = body.indexOf("INTO v_lic_blocked, v_lic_total")
    expect(lock).toBeGreaterThan(body.indexOf('IF p_apply THEN', body.indexOf('on apply the matched employee rows are locked FIRST')))
    expect(lock).toBeGreaterThan(0)
    expect(lock).toBeLessThan(list)
    expect(body.slice(lock - 220, lock)).toContain('FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL')
  })

  it('pins the md5 of the previous body the migration guards on and of the body it writes', () => {
    expect(md5(functionBody(NEW_STMT))).toBe('0d0dc99cbbb08a1049f01016f0a97894')
    expect(md5(functionBody(LICENCE_STMT))).toBe('6243f4e530308a7972dad49261d5959f')
  })

  it('is superseded only by 20261231300000 and 20270105110000 (their parity test pins those links): no other later migration redefines the function', () => {
    const later = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && f > LICENCE_NAME && f !== PROTECT_NAME && f !== DISTINCT_NAME && f !== DUPLICATE_FILTER_NAME && f !== KEEPS_APP_STATUS_NAME && f !== APP_TRANSFER_NAME && f !== STORE_MERGE_NAME && f !== DUP_ROWS_NAME && f !== IN_PLACE_NAME)
    for (const f of later) expect(read(f).includes(FN_HEADER), `${f} redefines ${FN_HEADER}`).toBe(false)
  })
})
