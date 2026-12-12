// lib/deployment-stats/reseed-keeps-newer-app-status-body-parity.test.ts
//
// Migration 20270117110500 re-creates public._reseed_employees_run (a ~1,250-line function) to keep a status the app changed after the sheet's export day
// (#2588, #1710). A re-typed body silently drops whatever the live function has, so the new statement may REMOVE only the 22 lines listed below (each one is
// re-emitted with an app_wins condition); every other line of the 20270109100100 statement must still be there, the same number of times. It also pins the
// md5 the production pre-check compares against, the rollback `sed` range and the ACL (mechanism of reseed-duplicate-ignores-cancelled-body-parity.test.ts).
// Failure caught: a hunk anchored on the wrong statement, a lost UPDATE block / licence statement, an ACL or SET clause dropped by the re-creation.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const OLD_NAME = '20270109100100_reseed_duplicate_ignores_cancelled.sql'
const NEW_NAME = '20270117110500_reseed_keeps_newer_app_status.sql'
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

const OLD_STMT = functionStatement(OLD_MIGRATION)
const NEW_STMT = functionStatement(NEW_MIGRATION)

// Every old line the new statement no longer carries verbatim (as a multiset: the three UPDATE branches repeat theirs).
const REMOVED = [
  '    os_conflict          boolean NOT NULL DEFAULT false',
  "    'status',           count(*) FILTER (WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),",
  "    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id",
  "    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL",
  "    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id",
  "    'end_date',         count(*) FILTER (WHERE (CASE",
  '    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status',
  '    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status',
  '    WHERE i.detachment_id IS NOT NULL',
  '    WHERE x.d IS NOT NULL AND x.d IS DISTINCT FROM e.end_date',
  '  WHERE i.status IS NOT NULL',
  "  WHERE i.status IN ('on_duty', 'borrowed')",
  "       WHERE COALESCE(i.status, CASE WHEN e.id IS NULL THEN 'for_interview' ELSE e.status END) IN ('on_duty', 'borrowed', 'issued_assignment_order')",
  "         AND public.licence_is_posting(e.status, e.detachment_id, COALESCE(i.status, e.status, 'for_interview'),",
  '                                       CASE WHEN e.id IS NULL THEN i.detachment_id ELSE COALESCE(i.detachment_id, e.detachment_id) END, e.id IS NULL)',
  ...Array(3).fill('      status                  = COALESCE(i.status, e.status),'),
  ...Array(3).fill('      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)'),
  "                                  'protected', v_samp_prot, 'old_site_conflicts', v_samp_conf),",
]

function removedLines(oldStmt: string, newStmt: string): string[] {
  const left = new Map<string, number>()
  for (const l of newStmt.split('\n')) left.set(l, (left.get(l) ?? 0) + 1)
  const out: string[] = []
  for (const l of oldStmt.split('\n')) {
    const c = left.get(l) ?? 0
    if (c > 0) left.set(l, c - 1)
    else out.push(l)
  }
  return out
}

describe('20270117110500 _reseed_employees_run: the 20270109100100 body with only the app-status hunks', () => {
  it('drops none of the old lines except the 22 it re-emits with an app_wins condition', () => {
    expect(removedLines(OLD_STMT, NEW_STMT).sort()).toEqual([...REMOVED].sort())
  })

  it('carries app_wins in every place a sheet value reaches status, end date or detachment: the 3 UPDATE branches, both target tables and the report', () => {
    const occ = (needle: string) => NEW_STMT.split(needle).length - 1
    expect(occ('CASE WHEN i.app_wins THEN e.status ELSE COALESCE(i.status, e.status) END')).toBe(3)
    expect(occ('WHEN i.app_wins THEN e.end_date')).toBe(3)
    expect(occ('CASE WHEN i.app_wins OR COALESCE(i.status, e.status) = ANY(v_terminal)')).toBe(3)
    expect(occ('WHERE NOT i.app_wins\n    AND i.status IS NOT NULL')).toBe(1)
    expect(occ("WHERE NOT i.app_wins\n    AND i.status IN ('on_duty', 'borrowed')")).toBe(1)
    expect(occ("'app_status_kept'")).toBe(2)
  })

  it('names the production pre-check md5 of the 20270109100100 body and the rollback range of that file', () => {
    const oldMd5 = md5(functionBody(OLD_STMT))
    expect(NEW_MIGRATION).toContain(`must equal ${oldMd5} `)
    const lines = OLD_MIGRATION.split('\n')
    const start = lines.findIndex((l) => l.startsWith('CREATE OR REPLACE FUNCTION public._reseed_employees_run('))
    const last = lines.length - (lines[lines.length - 1] === '' ? 1 : 0)
    expect(NEW_MIGRATION).toContain(`sed -n '${start + 1},${last}p' supabase/migrations/${OLD_NAME}`)
  })

  it('keeps the signature, SECURITY DEFINER, both SET clauses and the service-role-only ACL', () => {
    const head = NEW_STMT.slice(0, NEW_STMT.indexOf(OPEN_TAG))
    expect(head).toBe(OLD_STMT.slice(0, OLD_STMT.indexOf(OPEN_TAG)))
    expect(head).toContain('SECURITY DEFINER')
    expect(head).toContain("SET search_path TO 'public'")
    expect(head).toContain("SET statement_timeout TO '600s'")
    const tail = NEW_MIGRATION.slice(NEW_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length)
    expect(tail).toBe(OLD_MIGRATION.slice(OLD_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length))
    expect(tail).toContain('REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) FROM PUBLIC, anon, authenticated, service_role;')
    expect(tail).toContain('GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) TO service_role;')
  })

  // Failure caught: the pgTAP backfill case (supabase/tests/reseed_files_returns.test.sql) drifting from the migration's one-time statement, so it would keep
  // passing while the migration marks rows without evidence (R3-B1); and the migration losing the in-flight-apply guard that keeps the old body from running
  // after the swap (R2-B2: the apply advisory lock taken before anything else, a recent open run refused).
  it('keeps the pgTAP backfill case on the migration statement and the in-flight apply guard ahead of every change', () => {
    const a = NEW_MIGRATION.indexOf('INSERT INTO public.roster_import_status_audit (audit_id, run_id)\nSELECT a.id, m.run_id')
    expect(a).toBeGreaterThanOrEqual(0)
    const stmt = NEW_MIGRATION.slice(a, NEW_MIGRATION.indexOf(';\n', a) + 1)
    expect(stmt).toContain('m.status_audit_id = a.id OR m.created_at = a.changed_at')
    expect(stmt).not.toContain('roster_import_runs')
    expect(readFileSync(join(process.cwd(), 'supabase/tests/reseed_files_returns.test.sql'), 'utf8')).toContain(stmt)
    const guard = NEW_MIGRATION.indexOf("pg_advisory_xact_lock(hashtext('roster_import_apply'))")
    expect(guard).toBeGreaterThanOrEqual(0)
    expect(guard).toBeLessThan(NEW_MIGRATION.indexOf('CREATE TABLE IF NOT EXISTS public.roster_import_status_audit'))
    // the same open-run test as begin_roster_import_run (a run idle for under 6 hours stays open, however old its start): a long run still touching must be refused
    expect(readFileSync(join(process.cwd(), 'supabase/tests/reseed_files_returns.test.sql'), 'utf8')).toContain(NEW_MIGRATION.slice(NEW_MIGRATION.indexOf('DO $guard$'), NEW_MIGRATION.indexOf('$guard$;', NEW_MIGRATION.indexOf('DO $guard$') + 12) + 8))
    expect(NEW_MIGRATION).toContain("r.finished_at IS NULL AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) >= v_started - interval '6 hours'")
    // ... and the same idle-run close as begin_roster_import_run (R5-B1), under the same lock, ahead of the open-run test
    const begin = read('20261231300000_reseed_protect_confirmed_details.sql')
    const close = "SET finished_at = greatest(\n           r.started_at,\n           r.last_activity_at,\n           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),\n                    r.started_at)),\n         ok = false,\n         closed_stale = true\n   WHERE r.finished_at IS NULL\n     AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) < v_started - interval '6 hours';"
    expect(begin).toContain(close)
    const g = NEW_MIGRATION.indexOf('DO $guard$')
    expect(NEW_MIGRATION.indexOf(close, g)).toBeGreaterThan(NEW_MIGRATION.indexOf('pg_advisory_xact_lock', g))
    expect(NEW_MIGRATION.indexOf(close, g)).toBeLessThan(NEW_MIGRATION.indexOf('RAISE EXCEPTION', g))
    expect(read('20261231300000_reseed_protect_confirmed_details.sql')).toContain("AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) < v_started - interval '6 hours'")
  })
})

// ── 20270120100500 (#2945): a transfer the app made after the export day is kept ─────────────────────────────────────────────────────────────────────────
// It re-creates the function once more (the LATEST definition): the 20270117110500 statement with ONLY the app-transfer hunks. Failure caught: a re-typed body that
// drops something the live function has, an ACL / SET clause lost by the re-creation, or the stamp of the import's own transfers moved ahead of a write that can still
// move a guard (the import's move would then read as the app's on the next run and freeze the guard).
const TRANSFER_NAME = '20270120100500_reseed_keeps_app_transfer.sql'
const TRANSFER_MIGRATION = read(TRANSFER_NAME)
const TRANSFER_STMT = functionStatement(TRANSFER_MIGRATION)

// the seven old lines the new statement re-emits (the app-wins read, the kept-guards sample, the terminal clear that now remembers whom it emptied, the guard INSERT that
// now keeps the ids it created (R1-B2))
const TRANSFER_REMOVED = [
  "      FROM (SELECT a.employee_id, max((a.changed_at AT TIME ZONE 'Asia/Manila')::date) AS d",
  '             GROUP BY a.employee_id) x',
  '           max(i.app_changed_on) AS changed_on',
  '     GROUP BY e.id, e.guard_code, e.full_name, e.status',
  "                                                       'app_status', s.app_status, 'changed_on', s.changed_on) ORDER BY s.guard_code)",
  '               AND lower(trim(e.full_name)) = lower(trim(i.name))));',
  '      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);',
]

describe('20270120100500 _reseed_employees_run: the 20270117110500 body with only the app-transfer hunks', () => {
  it('drops none of the old lines except the seven it re-emits', () => {
    expect(removedLines(NEW_STMT, TRANSFER_STMT).sort()).toEqual([...TRANSFER_REMOVED].sort())
  })

  it('names the production pre-check md5 of the 20270117110500 body and the rollback range of that file', () => {
    const oldMd5 = md5(functionBody(NEW_STMT))
    expect(oldMd5).toBe('c8a056412b9ba2205f9e977dea35a32e')
    expect(TRANSFER_MIGRATION).toContain(`must equal ${oldMd5} `)
    const lines = NEW_MIGRATION.split('\n')
    const start = lines.findIndex((l) => l.startsWith('CREATE OR REPLACE FUNCTION public._reseed_employees_run('))
    const last = lines.length - (lines[lines.length - 1] === '' ? 1 : 0)
    expect(TRANSFER_MIGRATION).toContain(`sed -n '${start + 1},${last}p' supabase/migrations/${NEW_NAME}`)
    expect(md5(functionBody(TRANSFER_STMT))).toBe('29118e1542e3e628fae7b598aa7c2a34')
  })

  it('keeps the signature, SECURITY DEFINER, both SET clauses and the service-role-only ACL', () => {
    const head = TRANSFER_STMT.slice(0, TRANSFER_STMT.indexOf(OPEN_TAG))
    expect(head).toBe(NEW_STMT.slice(0, NEW_STMT.indexOf(OPEN_TAG)))
    const tail = TRANSFER_MIGRATION.slice(TRANSFER_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length)
    expect(tail).toBe(NEW_MIGRATION.slice(NEW_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length))
    expect(tail).toContain('REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) FROM PUBLIC, anon, authenticated, service_role;')
    expect(tail).toContain('GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean, date, bigint) TO service_role;')
  })

  it('reads only unstamped transfers, and stamps the import\'s own at the end of the apply block, after the last write that can move a guard', () => {
    const occ = (needle: string) => TRANSFER_STMT.split(needle).length - 1
    expect(occ('AND t.import_run_id IS NULL) u')).toBe(1)
    const stamp = TRANSFER_STMT.indexOf('UPDATE public.employees_detachment_audit t\n       SET import_run_id = p_import_run_id')
    expect(stamp).toBeGreaterThan(0)
    // after the movement filings, the terminal clear and the old-site upsert, before the read-only post-state report
    expect(stamp).toBeGreaterThan(TRANSFER_STMT.indexOf('INSERT INTO public.guard_movement_reports'))
    expect(stamp).toBeGreaterThan(TRANSFER_STMT.indexOf('SET detachment_id = NULL'))
    expect(stamp).toBeGreaterThan(TRANSFER_STMT.indexOf('INSERT INTO public.old_site_guard_details'))
    expect(stamp).toBeLessThan(TRANSFER_STMT.indexOf("'total_guards',    COUNT(*)"))
    // the floor is read inside the apply block before the first employees write
    expect(TRANSFER_STMT.indexOf('INTO v_det_floor')).toBeLessThan(TRANSFER_STMT.indexOf('UPDATE public.employees e SET'))
  })
})

// ── 20270121150500 (#3078, #3166): a store merge's repoint is not an app transfer ────────────────────────────────────────────────────────────────────────
// It re-creates log_employee_detachment_change() and, once more, the function (the LATEST definition): the 20270120100500 statement with ONLY the merge-tag read and the
// employee ids. Failure caught: a re-typed body that drops something the live function has, an ACL / SET clause lost by the re-creation, the merge tag read dropped
// (every merged guard would read as an app transfer again), or the rollback range / pre-check md5 drifting from the file they name.
const MERGE_NAME = '20270121150500_store_merge_not_app_transfer.sql'
const MERGE_MIGRATION = read(MERGE_NAME)
const MERGE_STMT = functionStatement(MERGE_MIGRATION)

// the five old lines the new statement re-emits (the app-wins read, the kept-guards CTE and its sample, the licence list and its source column)
const MERGE_REMOVED = [
  '               AND t.import_run_id IS NULL) u',
  '    SELECT e.guard_code, e.full_name, e.status AS app_status,',
  "         COALESCE((SELECT jsonb_agg(jsonb_build_object('guard_code', s.guard_code, 'name', s.full_name, 'sheet_status', s.sheet_status,",
  "  SELECT COALESCE(jsonb_agg(jsonb_build_object('guard_code', x.code, 'name', x.nm, 'employee_type', x.typ, 'state', x.v, 'licence_expiry_date', x.exp)",
  '             e.license_expiry_date AS exp,',
  // R3-B3: the by-name look-up of the inserted guard's id is gone (the id is assigned to the row before the INSERT and the terminal clear joins on it), and the INSERT column list gains id
  '               AND NOT (e.is_placeholder AND e.guard_code IS NULL)',
  '               AND lower(trim(e.full_name)) = lower(trim(i.name))))',
  '            AND NOT (e.is_placeholder AND e.guard_code IS NULL)',
  '            AND lower(trim(e.full_name)) = lower(trim(i2.name)))',
  '           OR (i.guard_code IS NULL AND i.name IS NOT NULL',
  '        AND (i2.guard_code IS NOT NULL OR i2.name IS NOT NULL)',
  '        AND e.id = ANY(v_det_inserted)',
  '        ON (i2.guard_code IS NOT NULL AND e.guard_code = i2.guard_code)',
  '        OR (i2.guard_code IS NULL AND i2.name IS NOT NULL',
  "      'guard', i.guard_code, i.name, COALESCE(i.status, 'for_interview'),",
  '      AND ((i.guard_code IS NOT NULL AND e.guard_code = i.guard_code)',
  '      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)',
  '      FROM _roster_in i2',
  '      JOIN public.employees e',
  '      ORDER BY i2.row_id, e.created_at DESC',
  '      SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid',
  '      WHERE i2.matched_employee_id IS NULL',
  '      employee_type, guard_code, full_name, status,',
  '    ) sub',
  '    FROM (',
  '    UPDATE _roster_in i SET inserted_employee_id = sub.eid',
  '    WHERE i.row_id = sub.row_id;',
]

const TRIGGER_HEADER = 'CREATE OR REPLACE FUNCTION public.log_employee_detachment_change()'
function triggerStatement(sql: string): string {
  const start = sql.indexOf(TRIGGER_HEADER)
  expect(start, 'log_employee_detachment_change not found').toBeGreaterThanOrEqual(0)
  expect(sql.indexOf(TRIGGER_HEADER, start + 1)).toBe(-1)
  const end = sql.indexOf('\n$$;\n', start)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;\n'.length)
}

describe('20270121150500 _reseed_employees_run: the 20270120100500 body with only the merge-tag and employee-id hunks', () => {
  it('drops none of the old lines except the five it re-emits and the by-name look-up of an inserted guard id (R3-B3)', () => {
    expect(removedLines(TRANSFER_STMT, MERGE_STMT).sort()).toEqual([...MERGE_REMOVED].sort())
  })

  it('reads the merge tag in the app-wins audit read only, and puts employee_id into both lists', () => {
    const occ = (needle: string) => MERGE_STMT.split(needle).length - 1
    expect(occ('AND t.import_run_id IS NULL\n            -- 20270121150500 (#3078)')).toBe(1)
    expect(occ('AND t.merge_id IS NULL) u')).toBe(1)
    expect(occ("'employee_id', s.employee_id")).toBe(1)
    expect(occ("'employee_id', x.eid")).toBe(1)
    expect(occ('e.license_expiry_date AS exp, e.id AS eid,')).toBe(1)
    expect(occ('SELECT e.id AS employee_id, e.guard_code')).toBe(1)
    // R2-B2 / R2-B3: the named stores are share-locked once, after the employee rows (R3-B1), and the inserted guard's id is filled into the licence list once
    expect(occ('ORDER BY d.id FOR KEY SHARE;')).toBe(1)
    expect(occ("'_rid', x.rid")).toBe(1)
    expect(occ("jsonb_build_object('employee_id', (SELECT i.inserted_employee_id")).toBe(1)
  })

  it('names the production pre-check md5 of the 20270120100500 body and the rollback ranges of that file, and pins the new body md5', () => {
    const oldMd5 = md5(functionBody(TRANSFER_STMT))
    expect(oldMd5).toBe('29118e1542e3e628fae7b598aa7c2a34')
    expect(MERGE_MIGRATION).toContain(`must equal ${oldMd5} `)
    expect(MERGE_MIGRATION).toContain(`'${oldMd5}' THEN`)
    const lines = TRANSFER_MIGRATION.split('\n')
    const start = lines.findIndex((l) => l.startsWith('CREATE OR REPLACE FUNCTION public._reseed_employees_run('))
    const last = lines.length - (lines[lines.length - 1] === '' ? 1 : 0)
    const tStart = lines.findIndex((l) => l.startsWith(TRIGGER_HEADER))
    const tEnd = lines.findIndex((l, i) => i > tStart && l === '$$;')
    expect(MERGE_MIGRATION).toContain(`sed -n '${tStart + 1},${tEnd + 1}p;${start + 1},${last}p' supabase/migrations/${TRANSFER_NAME}`)
    expect(md5(functionBody(MERGE_STMT))).toBe('ee545562a0c9fea4b1fbe56a2c925f09')
    expect(MERGE_MIGRATION).toContain('md5(prosrc) = ee545562a0c9fea4b1fbe56a2c925f09')
  })

  it('keeps the signature, SECURITY DEFINER, both SET clauses and the service-role-only ACL', () => {
    const head = MERGE_STMT.slice(0, MERGE_STMT.indexOf(OPEN_TAG))
    expect(head).toBe(TRANSFER_STMT.slice(0, TRANSFER_STMT.indexOf(OPEN_TAG)))
    const tail = MERGE_MIGRATION.slice(MERGE_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length)
    expect(tail).toBe(TRANSFER_MIGRATION.slice(TRANSFER_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length))
  })
})

describe('20270121150500 log_employee_detachment_change: the 20270120100500 trigger function plus the merge look-up', () => {
  const OLD_T = triggerStatement(TRANSFER_MIGRATION)
  const NEW_T = triggerStatement(MERGE_MIGRATION)

  it('pins the predecessor md5 the pre-check compares against, and keeps signature, SECURITY DEFINER, search_path and the service-role-only ACL', () => {
    const body = (stmt: string) => stmt.slice(stmt.indexOf('AS $$') + 5, stmt.lastIndexOf('$$;'))
    expect(md5(body(OLD_T))).toBe('d8b4c0d2a01e5ea970f7d993ca7286cd')
    expect(MERGE_MIGRATION).toContain("'d8b4c0d2a01e5ea970f7d993ca7286cd'")
    expect(NEW_T.slice(0, NEW_T.indexOf('AS $$'))).toBe(OLD_T.slice(0, OLD_T.indexOf('AS $$')))
    expect(MERGE_MIGRATION).toContain('REVOKE EXECUTE ON FUNCTION public.log_employee_detachment_change() FROM PUBLIC, anon, authenticated;')
    expect(MERGE_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.log_employee_detachment_change() TO service_role;')
  })

  it('removes only the INSERT column / value lines it extends, and binds the merge row to this transaction and the exact old / new store', () => {
    expect(removedLines(OLD_T, NEW_T).sort()).toEqual([
      '      (NEW.id, OLD.detachment_id, NEW.detachment_id, v_actor);',
      '      (employee_id, old_detachment_id, new_detachment_id, changed_by)',
    ])
    expect(NEW_T).toContain('m.merge_txid = txid_current() AND m.src_id = OLD.detachment_id AND m.dst_id = NEW.detachment_id')
  })
})

// ── 20270124100500 (#2587, #2523): duplicate old-site rows keep a guard-confirmed phone / civil status ──────────────────────────────────────────────────────
// It re-creates the function once more (the LATEST definition): the 20270121150500 statement with ONLY the since read (dated by the previous run's saved set) and the save of that set.
// Failure caught: a re-typed body that drops something the live function has, an ACL / SET clause lost by the re-creation, the pre-check md5 or rollback range drifting from the file
// they name, or the since read falling back to the dropped "readable cells disagree inside the chunk = export day" rule.
const DUP_NAME = '20270124100500_reseed_dup_rows_keep_confirmed.sql'
const DUP_MIGRATION = read(DUP_NAME)
const DUP_STMT = functionStatement(DUP_MIGRATION)

describe('20270124100500 _reseed_employees_run: the 20270121150500 body with only the since-from-previous-set and set-saving hunks', () => {
  it('removes only the old since lines and the INSERT lines it extends, and never reads a disagreement inside the chunk again', () => {
    const removed = removedLines(MERGE_STMT, DUP_STMT)
    // the old since comment (5 lines), the two "readable cells disagree" branches (14 lines) and the two INSERT lines it extends, and the civil_since line that now ends in a comma (the changed flags follow it), plus the three lines R1-B1 rewrites (the two 'employee field not blank' tests, now read from the blank flags, and the s_since line that now ends in a comma), and R3-B1 rewrites the ON CONFLICT 'captured_at = now();' line (clock_timestamp()); nothing else of the body is lost
    expect(removed.length).toBe(26)
    expect(removed).toContain('      (import_run_id, employee_id, contact_number, civil_status, street, city, contact_since, civil_status_since, export_day)')
    expect(DUP_STMT).not.toContain('IS DISTINCT FROM public._old_site_norm_phone(i.os_contact))')
    expect(DUP_STMT).toContain('s.import_run_id < p_import_run_id')
    expect(DUP_STMT).toContain('old_site_guard_details.contact_seen || EXCLUDED.contact_seen')
    expect(DUP_STMT).toContain('old_site_guard_details.civil_seen || EXCLUDED.civil_seen')
  })

  it('names the production pre-check md5 of the 20270121150500 body and the rollback range, and pins the new body md5', () => {
    const oldMd5 = md5(functionBody(MERGE_STMT))
    expect(oldMd5).toBe('ee545562a0c9fea4b1fbe56a2c925f09')
    expect(DUP_MIGRATION).toContain(`must equal ${oldMd5}.`)
    expect(DUP_MIGRATION).toContain(`'${oldMd5}' THEN`)
    const lines = MERGE_MIGRATION.split('\n')
    const start = lines.findIndex((l) => l.startsWith('CREATE OR REPLACE FUNCTION public._reseed_employees_run('))
    const last = lines.length - (lines[lines.length - 1] === '' ? 1 : 0)
    expect(DUP_MIGRATION).toContain(`sed -n '${start + 1},${last}p' supabase/migrations/${MERGE_NAME}`)
    expect(md5(functionBody(DUP_STMT))).toBe('60f6f7adf147f17e80d2d84478ad70c0')
    expect(DUP_MIGRATION).toContain('md5(prosrc) = 60f6f7adf147f17e80d2d84478ad70c0')
  })

  it('keeps the signature, SECURITY DEFINER, both SET clauses and the service-role-only ACL', () => {
    expect(DUP_STMT.slice(0, DUP_STMT.indexOf(OPEN_TAG))).toBe(MERGE_STMT.slice(0, MERGE_STMT.indexOf(OPEN_TAG)))
    const tail = DUP_MIGRATION.slice(DUP_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length)
    expect(tail).toBe(MERGE_MIGRATION.slice(MERGE_MIGRATION.indexOf(CLOSE_TAG) + CLOSE_TAG.length))
  })
})
