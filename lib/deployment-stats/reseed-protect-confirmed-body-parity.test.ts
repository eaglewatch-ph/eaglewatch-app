// lib/deployment-stats/reseed-protect-confirmed-body-parity.test.ts
//
// Migration 20261231300000 re-creates public._reseed_employees_run, a ~1000-line function, to keep a guard's confirmed contact number / civil status and
// to save the old site's values per run. A re-typed body silently drops whatever the live function had (the 20260825 trap), so the new statement must be
// the 20261227100100 statement (the LATEST before it: it carries the licence list and bulk grant) plus ONLY the planned hunks. This test removes each
// hunk from the new statement and demands the old statement back, byte for byte; it also pins the md5 the production pre-check compares against, the
// rollback `sed` range, and the ACL. Behaviour: supabase/tests/reseed_protect_confirmed_details.test.sql.
// Failure caught: a hunk anchored on the wrong line, a lost UPDATE block / licence statement, an ACL or SET clause dropped by the re-creation.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const OLD_NAME = '20261227100100_licence_posting_wired_paths.sql'
const NEW_NAME = '20261231300000_reseed_protect_confirmed_details.sql'
const OLD_MIGRATION = read(OLD_NAME)
const NEW_MIGRATION = read(NEW_NAME)

const FN_HEADER = 'CREATE OR REPLACE FUNCTION public._reseed_employees_run('
const OPEN_TAG = 'AS $function$'
const CLOSE_TAG = '\n$function$;\n'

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

const OLD_STMT = functionStatement(OLD_MIGRATION)
const NEW_STMT = functionStatement(NEW_MIGRATION)

/** Removes the whole lines from the one containing `from` up to (not including) the one containing `until`. */
function cutLines(stmt: string, from: string, until: string): string {
  expect(occurrences(stmt, from), `marker "${from}" must be unique`).toBe(1)
  const lines = stmt.split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i > a && l.includes(until))
  expect(b, `marker "${until}" not found after "${from}"`).toBeGreaterThan(a)
  return [...lines.slice(0, a), ...lines.slice(b)].join('\n')
}
function swap(stmt: string, from: string, to: string, label: string): string {
  expect(occurrences(stmt, from), `${label}: the added text must occur exactly once`).toBe(1)
  return stmt.replace(from, () => to)
}

// The hunks, as the NEW statement carries them (short ones spelled out; the long blocks are cut by their first and last line).
const H1_NEW = 'CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false, p_export_day date DEFAULT NULL, p_import_run_id bigint DEFAULT NULL)\n'
const H1_OLD = 'CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false)\n'
const H3A_NEW = `    inserted_employee_id uuid,
    -- the old site's raw cells (stripped text only), the date each value was first seen unchanged, and the protection decision
    os_contact           text,
    os_civil             text,
    os_street            text,
    os_city              text,
    contact_since        date,
    civil_since          date,
    contact_protected    boolean NOT NULL DEFAULT false,
    civil_protected      boolean NOT NULL DEFAULT false,
    os_conflict          boolean NOT NULL DEFAULT false
  ) ON COMMIT DROP;
`
const H3A_OLD = '    inserted_employee_id uuid\n  ) ON COMMIT DROP;\n'
const H3B_NEW = '    net_worth, detachment_id, date_resigned, date_dismissed, date_backed_out, awol_date,\n    os_contact, os_civil, os_street, os_city\n  )\n  SELECT\n'
const H3B_OLD = '    net_worth, detachment_id, date_resigned, date_dismissed, date_backed_out, awol_date\n  )\n  SELECT\n'
const H3C_NEW = `    NULLIF(r->>'awol_date','')::date,
    NULLIF(r->>'old_site_contact',''),
    NULLIF(r->>'old_site_civil_status',''),
    NULLIF(r->>'old_site_street',''),
    NULLIF(r->>'old_site_city','')
  FROM jsonb_array_elements(payload) r;
`
const H3C_OLD = "    NULLIF(r->>'awol_date','')::date\n  FROM jsonb_array_elements(payload) r;\n"
// The employee lock the licence body takes before its blocked list: moved up to the protection block, weakened to FOR NO KEY UPDATE.
const LOCK_OLD = `  -- on apply the matched employee rows are locked FIRST (id order, like every other multi-row employee writer): the list below then reads the rows the
  -- UPDATEs write, so an HR licence edit that committed while this waited is listed, never posted unreported under the bulk grant
  IF p_apply THEN
    PERFORM 1 FROM public.employees e
     WHERE e.id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL)
     ORDER BY e.id FOR UPDATE;
  END IF;
`
const LOCK_NEW = '  -- the matched employee rows were already locked (on apply) by the confirmed-details block above: the list below reads the rows the UPDATEs write\n'
const H6B_NEW = `    -- confirmed-details protection: counts, guard codes and field names only
    'export_day', p_export_day::text,
    'export_day_missing', (p_export_day IS NULL),
    'protected_by_confirmation', v_prot,
    'old_site_conflicts', v_conf,
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv, 'returns', v_samp_ret,
                                  'protected', v_samp_prot, 'old_site_conflicts', v_samp_conf),
`
const H6B_OLD = `    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv, 'returns', v_samp_ret),
`
// Review rounds 2-3: the import never matches an OPEN DMC placeholder (is_placeholder with no guard code) by name; a coded one is a real guard (three statements of the old body gained one filter line each).
const NM_NEW = `      AND i2.name IS NOT NULL
      -- an OPEN DMC placeholder (is_placeholder, no guard code) is never matched by name: its id can be claimed later for another person, so the sheet's personal
      -- fields must not land on it. One that was given a guard code is a real guard (the claim can never reuse it) and matches like any other.
      AND NOT (e.is_placeholder AND e.guard_code IS NULL)
      AND (
`
const NM_OLD = '      AND i2.name IS NOT NULL\n      AND (\n'
const TC_NEW = '               AND NOT (e.is_placeholder AND e.guard_code IS NULL)\n               AND lower(trim(e.full_name)) = lower(trim(i.name))));'
const TC_OLD = '               AND lower(trim(e.full_name)) = lower(trim(i.name))));'
const IL_NEW = '            AND NOT (e.is_placeholder AND e.guard_code IS NULL)\n            AND lower(trim(e.full_name)) = lower(trim(i2.name)))'
const IL_OLD = '            AND lower(trim(e.full_name)) = lower(trim(i2.name)))'

function withoutProtection(stmt: string): string {
  let t = stmt
  t = swap(t, H1_NEW, H1_OLD, 'H1')
  // H2: the DECLARE additions and the apply preconditions, up to the temp table
  t = cutLines(t, '-- confirmed-details protection: what the old site said last time', 'BEGIN')
  t = cutLines(t, '-- ── apply preconditions', '  CREATE TEMP TABLE _roster_in (')
  t = swap(t, H3A_NEW, H3A_OLD, 'H3a')
  t = swap(t, H3B_NEW, H3B_OLD, 'H3b')
  t = swap(t, H3C_NEW, H3C_OLD, 'H3c')
  t = swap(t, LOCK_NEW, LOCK_OLD, 'lock')
  // H5: the protection block, up to the prior-code snapshot header
  t = cutLines(t, '-- ── confirmed-details protection (contact number, civil status)', '-- ── prior-code markers: snapshot')
  // H6a: the snapshot insert, up to the post-state select
  t = cutLines(t, '-- the old site\'s values this run read, one row per resolved employee', "    SELECT jsonb_build_object(\n      'total_guards'".split('\n')[0])
  t = swap(t, H6B_NEW, H6B_OLD, 'H6b')
  t = swap(t, NM_NEW, NM_OLD, 'name match')
  t = swap(t, TC_NEW, TC_OLD, 'terminal clear')
  t = swap(t, IL_NEW, IL_OLD, 'inserted-id lookup')
  return t
}

describe('the body that production holds before this migration (20261227100100)', () => {
  it('the migration header records the md5 of that body, computed here from the file (text between AS $function$ and $function$), and "mismatch = STOP"', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('CREATE OR REPLACE FUNCTION public._old_site_norm_phone'))
    const oldMd5 = md5(functionBody(OLD_STMT))
    expect(oldMd5).toBe('6243f4e530308a7972dad49261d5959f')
    expect(header).toContain(`must equal ${oldMd5}`)
    expect(header).toMatch(/mismatch = STOP/)
    expect(header).toContain('ROLLBACK')
    expect(header).toContain(OLD_NAME)
  })

  it('the header ROLLBACK line range is the old CREATE statement, exactly', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('CREATE OR REPLACE FUNCTION public._old_site_norm_phone'))
    const first = lineNumber(OLD_MIGRATION, FN_HEADER)
    const last = first + OLD_STMT.replace(/\n$/, '').split('\n').length - 1
    expect(header).toContain(`sed -n '${first},${last}p' supabase/migrations/${OLD_NAME}`)
    expect(OLD_MIGRATION.split('\n')[last - 1]).toBe('$function$;')
  })
})

describe('20261231300000 _reseed_employees_run: the 20261227100100 body plus the planned hunks only', () => {
  it('is the old statement byte for byte once the confirmed-details hunks are removed: the three UPDATE employees blocks, the licence list and bulk grant, and every counter are untouched', () => {
    expect(NEW_STMT).not.toBe(OLD_STMT)
    expect(withoutProtection(NEW_STMT)).toBe(OLD_STMT)
    expect(occurrences(NEW_STMT, 'UPDATE public.employees e SET')).toBe(occurrences(OLD_STMT, 'UPDATE public.employees e SET'))
    expect(NEW_STMT).toContain("PERFORM public.licence_grant_internal('bulk', NULL, NULL, NULL, '_reseed_employees_run');")
    expect(NEW_STMT).toContain("'licence_blocked_on_duty', v_lic_blocked,")
  })

  it('the old and the new function carry the same attribute lines except the argument list (SET clauses: hard rule h33)', () => {
    const attrs = (stmt: string) => stmt.slice(stmt.indexOf('\n'), stmt.indexOf(OPEN_TAG) + OPEN_TAG.length)
    expect(attrs(NEW_STMT)).toBe(attrs(OLD_STMT))
    for (const line of [' SECURITY DEFINER', " SET search_path TO 'public'", " SET statement_timeout TO '600s'", ' LANGUAGE plpgsql', ' RETURNS jsonb']) {
      expect(NEW_STMT, line).toContain(`\n${line}\n`)
    }
  })

  it('drops the 2-argument function first, in the same file, before the CREATE', () => {
    const drop = NEW_MIGRATION.indexOf('DROP FUNCTION public._reseed_employees_run(jsonb, boolean);')
    expect(drop).toBeGreaterThan(0)
    expect(drop).toBeLessThan(NEW_MIGRATION.indexOf(FN_HEADER))
  })

  it('keeps the service-role-only ACL on the 4-argument signature: revoked from PUBLIC, anon, authenticated, service_role, then exactly one GRANT to service_role', () => {
    const sig = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'
    expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon, authenticated, service_role;`)
    const grants = NEW_MIGRATION.split('\n').filter((l) => /^\s*GRANT\b/i.test(l) && l.includes('_reseed_employees_run'))
    expect(grants).toEqual([`GRANT EXECUTE ON FUNCTION ${sig} TO service_role;`])
  })

  it('locks the matched employees FOR NO KEY UPDATE (never FOR UPDATE) before the protection decision, the licence list and every UPDATE', () => {
    const body = functionBody(NEW_STMT)
    expect(body.split('\n').filter((l) => !l.trim().startsWith('--') && /\bFOR UPDATE\b/.test(l))).toEqual([])
    const lock = body.indexOf('ORDER BY e.id FOR NO KEY UPDATE;')
    expect(occurrences(body, 'FOR NO KEY UPDATE')).toBe(2) // the comment names it once, the statement once
    expect(lock).toBeGreaterThan(body.indexOf('IF p_apply THEN', body.indexOf('on apply the matched employee rows are locked FIRST')))
    expect(lock).toBeLessThan(body.indexOf('contact_protected = ('))
    expect(lock).toBeLessThan(body.indexOf("INTO v_lic_blocked, v_lic_total"))
    expect(lock).toBeLessThan(body.indexOf('UPDATE public.employees e SET'))
    expect(lock).toBeLessThan(body.indexOf("'contact_number',   count(*) FILTER"))
  })

  it('an apply takes the roster-import advisory lock first: before the newer-run check, the run-row read and the matching (two overlapping runs must not both insert the same unmatched new guard)', () => {
    const body = functionBody(NEW_STMT)
    const lock = "PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));"
    expect(occurrences(body, lock)).toBe(1)
    const at = body.indexOf(lock)
    expect(body.slice(0, at)).not.toMatch(/^\s*(SELECT|UPDATE|INSERT|CREATE|PERFORM|IF EXISTS)\b/m)
    expect(body.lastIndexOf('IF p_apply THEN', at)).toBeGreaterThan(body.indexOf('BEGIN\n'))
    expect(body.slice(body.lastIndexOf('IF p_apply THEN', at), at)).not.toMatch(/RAISE|SELECT/)
    expect(at).toBeLessThan(body.indexOf('r.run_id > p_import_run_id'))
    expect(at).toBeLessThan(body.indexOf('FROM public.roster_import_runs r'))
    expect(at).toBeLessThan(body.indexOf('CREATE TEMP TABLE _roster_in'))
    expect(at).toBeLessThan(body.indexOf('matched_employee_id ='))
  })

  it('looks for a newer run AGAIN right after taking the employee lock (an older chunk that waited must not overwrite a newer run that committed meanwhile)', () => {
    const body = functionBody(NEW_STMT)
    const check = 'IF EXISTS (SELECT 1 FROM public.roster_import_runs r WHERE r.run_id > p_import_run_id) THEN'
    expect(occurrences(body, check)).toBe(2)
    const lock = body.indexOf('ORDER BY e.id FOR NO KEY UPDATE;')
    const second = body.indexOf(check, body.indexOf(check) + 1)
    expect(second).toBeGreaterThan(lock)
    expect(second - lock).toBeLessThan(600) // inside the same IF p_apply block, before the protection decision
    expect(second).toBeLessThan(body.indexOf('contact_protected = ('))
  })

  it('refuses an untracked, undated, closed, mismatched or out-of-order apply with 22023 before the first temp table is created', () => {
    const body = functionBody(NEW_STMT)
    const first = body.indexOf('CREATE TEMP TABLE _roster_in')
    const pre = body.slice(0, first)
    for (const text of ['p_export_day IS NULL', 'p_import_run_id IS NULL', 'r.finished_at IS NULL', 'FOR SHARE', 'IS DISTINCT FROM p_export_day', 'r.run_id > p_import_run_id', 'p_export_day < v_last_export']) {
      expect(pre, text).toContain(text)
    }
    expect(occurrences(pre, "ERRCODE = '22023'")).toBe(6)
    expect(pre).toContain('COALESCE(r.covered_through, r.run_day)')
  })
})

describe('20261231300000 retry rules and repaired reports: the pinned statements', () => {
  const body = functionBody(NEW_STMT)
  const normalised = (sql: string) => sql.replace(/\s+/g, ' ')

  it('has no failed-run cutoff left: no written-since columns, no failed-run lateral, no pre-write capture', () => {
    for (const gone of ['written_since', 'c_wsince', 's_wsince', 'pre_contact', 'pre_civil', 'fs.contact_since', 'fs.civil_status_since', 'r.ok']) {
      expect(NEW_MIGRATION.split('\n').filter((l) => !l.trim().startsWith('--') && l.includes(gone)), gone).toEqual([])
    }
  })

  it('since reads the newest earlier snapshot of ANY run (no run-outcome join), an apply reads its own run too (<=), a dry run reads all, and a cell it cannot read is skipped per field', () => {
    const b = normalised(body)
    expect(b).not.toContain('JOIN public.roster_import_runs r ON r.run_id = s.import_run_id')
    expect(occurrences(b, '(p_import_run_id IS NULL OR s.import_run_id <= p_import_run_id)')).toBe(2)
    expect(b).not.toContain('s.import_run_id < p_import_run_id')
    expect(b).toContain('AND public._old_site_phone_readable(s.contact_number) ORDER BY s.import_run_id DESC LIMIT 1')
    expect(b).toContain('AND public._old_site_civil_readable(s.civil_status) ORDER BY s.import_run_id DESC LIMIT 1')
    // a row whose own cell is unreadable carries the since of the last readable row
    expect(b).toContain('ELSE COALESCE(pc.contact_since, p_export_day) END')
    expect(b).toContain('ELSE COALESCE(pv.civil_status_since, p_export_day) END')
  })

  it('protection compares the report time with the Manila midnight after since only, picks the latest report deterministically and never reads a report value', () => {
    const b = normalised(body)
    expect(occurrences(b, "c.last_at >= (i.contact_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'")).toBe(2) // the field and the second-number branch
    expect(occurrences(b, "c.last_at >= (i.civil_since + 1)::timestamp AT TIME ZONE 'Asia/Manila'")).toBe(1)
    expect(b).toContain('ORDER BY ar.submitted_at DESC, ar.id DESC LIMIT 1')
    expect(b).not.toMatch(/ar\.(contact_number|civil_status)/)
  })

  it('the snapshot upsert keeps an earlier chunk\'s readable cell and its since when the later chunk\'s cell is unreadable, per field', () => {
    const b = normalised(body)
    for (const field of ['contact_number', 'contact_since']) {
      expect(b).toContain(`${field} = CASE WHEN public._old_site_phone_readable(EXCLUDED.contact_number) OR NOT public._old_site_phone_readable(old_site_guard_details.contact_number) THEN EXCLUDED.${field} ELSE old_site_guard_details.${field} END`)
    }
    expect(b).toContain('civil_status = CASE WHEN public._old_site_civil_readable(EXCLUDED.civil_status) OR NOT public._old_site_civil_readable(old_site_guard_details.civil_status) THEN EXCLUDED.civil_status ELSE old_site_guard_details.civil_status END')
    expect(b).toContain('civil_status_since = CASE WHEN public._old_site_civil_readable(EXCLUDED.civil_status) OR NOT public._old_site_civil_readable(old_site_guard_details.civil_status) THEN EXCLUDED.civil_status_since ELSE old_site_guard_details.civil_status_since END')
  })

  it('rule 1 runs after the advisory lock and the newer-run check and before the first temp table, and compares with ANY run\'s saved rows, the caller\'s own included (a run re-dated after it committed a chunk)', () => {
    const lock = body.indexOf("PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));")
    const rule = body.indexOf('p_export_day < v_last_export')
    expect(normalised(body)).toContain('SELECT max(g.export_day) INTO v_last_export FROM public.old_site_guard_details g;')
    expect(rule).toBeGreaterThan(lock)
    expect(rule).toBeGreaterThan(body.indexOf('r.run_id > p_import_run_id'))
    expect(rule).toBeLessThan(body.indexOf('CREATE TEMP TABLE _roster_in'))
  })

  it('the civil-status values the SQL readability test accepts are exactly the parser\'s ALLOWED_CIVIL', () => {
    const py = readFileSync(join(process.cwd(), 'scripts/reseed_employees_from_xls_2026_11_13.py'), 'utf8')
    const parser = /^ALLOWED_CIVIL\s*=\s*\{([^}]*)\}/m.exec(py)
    expect(parser, 'ALLOWED_CIVIL not found in the parser').not.toBeNull()
    const values = (list: string) => [...list.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]).sort()
    const fn = NEW_MIGRATION.slice(NEW_MIGRATION.indexOf('FUNCTION public._old_site_civil_readable('), NEW_MIGRATION.indexOf('REVOKE ALL ON FUNCTION public._old_site_norm_phone'))
    const sql = /ARRAY\[([^\]]*)\]/.exec(fn)
    expect(sql, 'the allowed list is not in _old_site_civil_readable').not.toBeNull()
    expect(values(sql![1])).toEqual(values(parser![1]))
    expect(values(parser![1]).length).toBeGreaterThan(0)
  })

  it('a report the migration pulled back from the future is never a confirmation: the repair sets the flag, the lookup skips it, the session trigger owns it, and the repair runs after the trigger exists', () => {
    expect(body).toContain('AND NOT ar.submitted_at_repaired')
    expect(NEW_MIGRATION).toContain('ADD COLUMN IF NOT EXISTS submitted_at_repaired boolean NOT NULL DEFAULT false;')
    const repair = 'UPDATE public.accessibility_reports SET submitted_at = clock_timestamp(), submitted_at_repaired = true WHERE submitted_at > clock_timestamp();'
    expect(occurrences(NEW_MIGRATION, repair)).toBe(1)
    const create = NEW_MIGRATION.indexOf('CREATE TRIGGER trg_accessibility_reports_confirmation_guard')
    expect(create).toBeGreaterThan(0)
    expect(NEW_MIGRATION.indexOf(repair)).toBeGreaterThan(create)
    expect(NEW_MIGRATION.indexOf('ADD COLUMN IF NOT EXISTS submitted_at_repaired')).toBeLessThan(create)
    const guard = NEW_MIGRATION.slice(NEW_MIGRATION.indexOf('CREATE OR REPLACE FUNCTION public.accessibility_reports_confirmation_guard()'), create)
    expect(guard).toContain('NEW.submitted_at_repaired := false;')
    expect(guard).toContain('NEW.submitted_at_repaired := OLD.submitted_at_repaired;')
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('CREATE OR REPLACE FUNCTION public._old_site_norm_phone'))
    expect(header).toContain('select count(*) from\n-- public.accessibility_reports where submitted_at > now() returns 0;')
  })
})

describe('20261231300000 review round 1: pinned statements', () => {
  const py = readFileSync(join(process.cwd(), 'scripts/reseed_employees_from_xls_2026_11_13.py'), 'utf8')
  const words = (list: string) => [...list.matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2])

  it('the SQL no-value spellings (minus the empty string) are exactly the parser\'s PLACEHOLDER_VALUES', () => {
    // failure caught: a spelling added to the parser's list makes it blank a cell that SQL still saves as a readable phone, resetting "since" (A -> spelling -> A)
    const parser = /^PLACEHOLDER_VALUES\s*=\s*\{([^}]*)\}/m.exec(py)
    expect(parser, 'PLACEHOLDER_VALUES not found in the parser').not.toBeNull()
    const fn = NEW_MIGRATION.slice(NEW_MIGRATION.indexOf('FUNCTION public._old_site_norm_civil('), NEW_MIGRATION.indexOf('FUNCTION public._old_site_phone_readable('))
    const sql = /lower\(x\.v\) IN \(([^)]*)\)/.exec(fn)
    expect(sql, 'the no-value list is not in _old_site_norm_civil').not.toBeNull()
    expect(words(sql![1]).filter((w) => w !== '').sort()).toEqual(words(parser![1]).sort())
    expect(words(parser![1]).length).toBeGreaterThan(0)
  })

  it('the repair of future-dated reports also recomputes the stamp of every profile whose last_accessibility_at is in the future, from the surviving reports (as the delete trigger does)', () => {
    // failure caught: the report is pulled back but the guard's profile keeps a 2099 stamp and passes the 15-day accessibility gate for decades
    const repair = NEW_MIGRATION.indexOf('UPDATE public.accessibility_reports SET submitted_at = clock_timestamp()')
    const stamp = NEW_MIGRATION.replace(/\s+/g, ' ')
    expect(stamp).toContain(
      'UPDATE public.profiles p SET last_accessibility_at = (SELECT max(ar.submitted_at) FROM public.accessibility_reports ar JOIN public.employees e ON e.id = ar.employee_id WHERE e.user_id = p.id OR p.id = ANY (COALESCE(e.linked_user_ids, \'{}\'))) WHERE p.last_accessibility_at > clock_timestamp();')
    expect(NEW_MIGRATION.indexOf('UPDATE public.profiles p SET last_accessibility_at')).toBeGreaterThan(repair)
  })

  it('begin_roster_import_run is the 20261105120000 body plus the apply-wide advisory lock before the insert, with the same attributes and ACL', () => {
    // failure caught: a run opened between an apply's last newer-run check and its movement stamps takes the movement for itself
    const OLD = read('20261105120000_stats_import_files_returns.sql')
    const stmt = (sql: string) => {
      const a = sql.indexOf('CREATE OR REPLACE FUNCTION public.begin_roster_import_run()')
      expect(a).toBeGreaterThanOrEqual(0)
      return sql.slice(a, sql.indexOf('\n$$;\n', a) + 5)
    }
    const lock = "  PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));\n"
    const oldStmt = stmt(OLD)
    const newStmt = stmt(NEW_MIGRATION)
    expect(newStmt.split(lock).length - 1).toBe(1)
    const without = newStmt.split('\n').filter((l) => !l.startsWith('  -- R1-B8')).join('\n').replace(lock, '')
    expect(without).toBe(oldStmt)
    expect(newStmt.indexOf(lock)).toBeLessThan(newStmt.indexOf('UPDATE public.roster_import_runs r'))
    expect(NEW_MIGRATION).toContain('REVOKE EXECUTE ON FUNCTION public.begin_roster_import_run() FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT  EXECUTE ON FUNCTION public.begin_roster_import_run() TO service_role;')
  })
})

// 20270105110000 (licence-blocked list counts a person once, #2533) restates the function once more (the LATEST definition): the 20261231300000 statement
// with ONLY the licence-blocked query changed.
const DISTINCT_NAME = '20270105110000_reseed_licence_blocked_distinct.sql'
// 20270109100100 (duplicate checks ignore cancelled / withdrawn, #1753) is the next restatement: lib/deployment-stats/reseed-duplicate-ignores-cancelled-body-parity.test.ts pins it.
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
const DISTINCT_MIGRATION = read(DISTINCT_NAME)
const DISTINCT_STMT = functionStatement(DISTINCT_MIGRATION)

describe('20270105110000 _reseed_employees_run: the 20261231300000 body with only the licence-blocked query changed (the LATEST definition)', () => {
  const OLD_Q = `  SELECT COALESCE(jsonb_agg(jsonb_build_object('guard_code', x.code, 'name', x.nm, 'employee_type', x.typ, 'state', x.v, 'licence_expiry_date', x.exp)
                            ORDER BY x.code NULLS LAST, x.nm), '[]'::jsonb), count(*)::int
    INTO v_lic_blocked, v_lic_total
    FROM (
      SELECT COALESCE(e.guard_code, i.guard_code) AS code, COALESCE(e.full_name, i.name) AS nm, COALESCE(e.employee_type, 'guard') AS typ,
`
  const NEW_Q = `  -- one entry per PERSON: two sheet rows that resolve to the same employee list (and count) them once (#2533); a row with no match stays one entry per sheet row
  SELECT COALESCE(jsonb_agg(jsonb_build_object('guard_code', x.code, 'name', x.nm, 'employee_type', x.typ, 'state', x.v, 'licence_expiry_date', x.exp)
                            ORDER BY x.code NULLS LAST, x.nm, x.rid), '[]'::jsonb), count(*)::int
    INTO v_lic_blocked, v_lic_total
    FROM (
      SELECT DISTINCT ON (e.id, CASE WHEN e.id IS NULL THEN i.row_id END)
             i.row_id AS rid,
             COALESCE(e.guard_code, i.guard_code) AS code, COALESCE(e.full_name, i.name) AS nm, COALESCE(e.employee_type, 'guard') AS typ,
`
  const OLD_TAIL = `e.id IS NULL)
    ) x
`
  const NEW_TAIL = `e.id IS NULL)
       ORDER BY e.id, CASE WHEN e.id IS NULL THEN i.row_id END, i.row_id
    ) x
`

  it('is the 20261231300000 statement byte for byte once the two licence-blocked hunks are reverted: every counter, UPDATE block, the bulk grant and the SET clauses are untouched', () => {
    // failure caught: a re-typed body that drops a behaviour of the live function while fixing the double count
    expect(DISTINCT_STMT).not.toBe(NEW_STMT)
    const back = swap(swap(DISTINCT_STMT, NEW_Q, OLD_Q, 'list head'), NEW_TAIL, OLD_TAIL, 'list tail')
    expect(back).toBe(NEW_STMT)
    expect(DISTINCT_STMT).toContain("PERFORM public.licence_grant_internal('bulk', NULL, NULL, NULL, '_reseed_employees_run');")
  })

  it('the migration header records the md5 of the 20261231300000 body it replaces, computed here from the file, with "mismatch = STOP"', () => {
    // failure caught: a header without the value, so the owner's production pre-check has nothing to compare md5(prosrc) against before the replace
    const header = DISTINCT_MIGRATION.slice(0, DISTINCT_MIGRATION.indexOf(FN_HEADER))
    const prevMd5 = md5(functionBody(NEW_STMT))
    expect(prevMd5).toBe('0dd19a3da1b341e86a7d114990d2bcf7')
    expect(header).toContain(`must equal ${prevMd5}`)
    expect(header).toMatch(/mismatch = STOP/)
  })

  it('keeps the ACL (service_role only) and the rollback range names the real lines of 20261231300000', () => {
    expect(DISTINCT_MIGRATION).toContain('REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) FROM PUBLIC, anon, authenticated, service_role;')
    expect(DISTINCT_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) TO service_role;')
    expect(DISTINCT_MIGRATION).not.toMatch(/\bDROP FUNCTION\b/)
    const lines = NEW_MIGRATION.split('\n')
    const first = lineNumber(NEW_MIGRATION, FN_HEADER)
    const last = lines.findIndex((l) => l.startsWith('GRANT EXECUTE ON FUNCTION public._reseed_employees_run(')) + 1
    expect(DISTINCT_MIGRATION).toContain(`sed -n '${first},${last}p' supabase/migrations/${NEW_NAME}`)
  })

  it('no migration after it contains the CREATE', () => {
    const later = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && f > DISTINCT_NAME && f !== DUPLICATE_FILTER_NAME && f !== KEEPS_APP_STATUS_NAME && f !== APP_TRANSFER_NAME && f !== STORE_MERGE_NAME && f !== DUP_ROWS_NAME && f !== IN_PLACE_NAME)
    for (const f of later) expect(read(f).includes(FN_HEADER), `${f} redefines ${FN_HEADER}`).toBe(false)
  })
})

describe('20261231300000 is superseded only by 20270105110000 (pinned above): no other later migration redefines the function', () => {
  it('no migration between them or after them but that one contains the CREATE', () => {
    const later = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && f > NEW_NAME && f !== DISTINCT_NAME && f !== DUPLICATE_FILTER_NAME && f !== KEEPS_APP_STATUS_NAME && f !== APP_TRANSFER_NAME && f !== STORE_MERGE_NAME && f !== DUP_ROWS_NAME && f !== IN_PLACE_NAME)
    for (const f of later) expect(read(f).includes(FN_HEADER), `${f} redefines ${FN_HEADER}`).toBe(false)
  })
})

describe('20261231300000 review round 2: the placeholder end-to-end proof uses the app\'s own history list', () => {
  it('the table.column list the pgTAP file hands the claim RPC is exactly lib/dmc/placeholder-history-inventory.json "checked"', () => {
    // failure caught: a history table added to the app's list while the proof keeps an old copy, so the "claim reuses the placeholder after an import" proof
    // stops covering the table a new import write could touch
    const sql = readFileSync(join(process.cwd(), 'supabase/tests/reseed_protect_confirmed_details.test.sql'), 'utf8')
    const at = sql.indexOf("'Placeholder98, Test', date '2026-11-01'")
    expect(at, 'the claim call was not found in the pgTAP file').toBeGreaterThan(-1)
    const arr = /array\[([^\]]*)\]/.exec(sql.slice(at))
    expect(arr, 'the history array was not found after the claim call').not.toBeNull()
    const embedded = [...arr![1].matchAll(/'([a-z_0-9]+\.[a-z_0-9]+)'/g)].map((m) => m[1])
    const inventory = JSON.parse(readFileSync(join(process.cwd(), 'lib/dmc/placeholder-history-inventory.json'), 'utf8')) as { checked: Array<{ table: string; column: string }> }
    expect(embedded).toEqual(inventory.checked.map((c) => `${c.table}.${c.column}`))
    expect(embedded.length).toBeGreaterThan(0)
  })
})
