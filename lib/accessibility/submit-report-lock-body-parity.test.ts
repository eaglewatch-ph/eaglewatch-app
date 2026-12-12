// lib/accessibility/submit-report-lock-body-parity.test.ts
//
// Migration 20261231300000 re-creates public.submit_accessibility_report so that the guard's submit and a roster import chunk cannot overwrite each other
// unseen: the ownership read becomes a FOR NO KEY UPDATE row lock, the function gets SET lock_timeout = '5s', and contact_number / civil_status are
// recomputed against the LOCKED row. Everything else must stay the 20260427070000 statement (the latest CREATE of this function; later migrations only
// change its ACL). Failure caught: a re-typed body that drops the ownership check, the employees UPDATE or a column of the report INSERT; a lock that
// is FOR UPDATE (queues the guard's other inserts behind a whole import chunk); a changed signature or ACL. The Form tab migration (20270103100000) re-creates
// it once more for 'a NULL argument keeps the locked row's value' (#2595); the last two tests pin that its arguments and ACL stay these.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')
const OLD_NAME = '20260427070000_self_service_rpcs_for_profile_and_accessibility.sql'
const NEW_NAME = '20261231300000_reseed_protect_confirmed_details.sql'
const FORM_TAB_NAME = '20270103100000_accessibility_form_settings.sql'
const F6_NAME = '20270120120200_accessibility_address_check.sql'
const EXPECTED_NAME = '20270122085000_accessibility_submit_expected_address.sql'
const OLD_MIGRATION = read(OLD_NAME)
const NEW_MIGRATION = read(NEW_NAME)

const HEADER = 'CREATE OR REPLACE FUNCTION public.submit_accessibility_report('
const CLOSE = '\n$$;\n'
function statement(sql: string): string {
  const start = sql.indexOf(HEADER)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(sql.indexOf(HEADER, start + 1), 'created twice in one file').toBe(-1)
  const end = sql.indexOf(CLOSE, start)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + CLOSE.length)
}
const body = (stmt: string) => stmt.slice(stmt.indexOf('AS $$') + 'AS $$'.length, stmt.lastIndexOf('$$'))
const md5 = (s: string) => createHash('md5').update(s).digest('hex')
const lineNumber = (sql: string, needle: string) => sql.slice(0, sql.indexOf(needle)).split('\n').length
const OLD_STMT = statement(OLD_MIGRATION)
const NEW_STMT = statement(NEW_MIGRATION)

function once(text: string, from: string, to: string): string {
  expect(text.split(from).length - 1, `anchor must be unique: ${from.slice(0, 50)}`).toBe(1)
  return text.replace(from, () => to)
}

describe('submit_accessibility_report: the 20260427070000 statement plus the lock, the lock_timeout and the recompute only', () => {
  it('equals the old statement with exactly those hunks applied at their anchors', () => {
    let t = OLD_STMT
    t = once(t, "SECURITY DEFINER SET search_path = public AS $$\nDECLARE\n  v_uid uuid := auth.uid();\n  v_emp record;\n  v_id  uuid;\nBEGIN\n",
      "SECURITY DEFINER SET search_path = public SET lock_timeout = '5s' AS $$\nDECLARE\n  v_uid uuid := auth.uid();\n  v_emp record;\n  v_id  uuid;\n  v_cf  text[];\n  v_had boolean;\nBEGIN\n")
    t = once(t, '  SELECT id, user_id, linked_user_ids INTO v_emp\n    FROM public.employees WHERE id = p_employee_id;\n',
      `  -- the ownership read IS the lock (FOR NO KEY UPDATE: the same lock the roster import takes, which does not queue the guard's other inserts): either this
  -- report or an import chunk that holds the row commits first and the other then reads the committed result
  SELECT id, user_id, linked_user_ids, contact_number, civil_status INTO v_emp
    FROM public.employees WHERE id = p_employee_id
     FOR NO KEY UPDATE;
`)
    t = once(t, "    RAISE EXCEPTION 'Not authorized for this employee';\n  END IF;\n\n  IF p_had_changes THEN\n",
      `    RAISE EXCEPTION 'Not authorized for this employee';
  END IF;

  -- the roster import writes only contact_number and civil_status on an existing row, so only those can have changed under the guard's open form: for
  -- those two fields the LOCKED row decides whether the report lists them (differs from the submitted value: listed and written, so the guard's
  -- confirmation wins; equal: not listed, whatever the form computed). Other fields in the caller's list are untouched. NULL elements are dropped first (they would make
  -- the ANY tests below NULL and skip the recompute).
  v_cf := array_remove(COALESCE(p_changed_fields, ARRAY[]::text[]), NULL);
  IF btrim(COALESCE(v_emp.contact_number, '')) IS DISTINCT FROM btrim(COALESCE(p_contact_number, '')) THEN
    IF NOT 'contact_number' = ANY (v_cf) THEN v_cf := v_cf || 'contact_number'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'contact_number'); END IF;
  IF btrim(COALESCE(v_emp.civil_status, '')) IS DISTINCT FROM btrim(COALESCE(p_civil_status, '')) THEN
    IF NOT 'civil_status' = ANY (v_cf) THEN v_cf := v_cf || 'civil_status'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'civil_status'); END IF;
  v_had := cardinality(v_cf) > 0;

  IF v_had THEN
    -- only the fields the report lists are written (the caller's, plus the two the locked row disagreed on), each from its own form value: never the
    -- rest of the form over an edit that committed between the form's read and this lock
`)
    // each column keeps its value unless the report lists its field
    t = once(t, "       SET contact_number            = NULLIF(TRIM(p_contact_number), ''),\n" +
      "           civil_status              = NULLIF(TRIM(p_civil_status), ''),\n" +
      "           street                    = NULLIF(TRIM(p_address_line_1), ''),\n" +
      "           barangay                  = NULLIF(TRIM(p_address_line_2), ''),\n" +
      "           city                      = NULLIF(TRIM(p_city), ''),\n" +
      "           mode_of_transportation    = NULLIF(TRIM(p_mode_of_transportation), ''),\n" +
      "           travel_time_to_detachment = NULLIF(TRIM(p_travel_time_to_detachment), ''),\n" +
      "           travel_time_home          = NULLIF(TRIM(p_travel_time_home), ''),\n" +
      "           children_visit_frequency  = NULLIF(TRIM(p_children_visit_frequency), ''),\n" +
      "           spouse_visit_frequency    = NULLIF(TRIM(p_spouse_visit_frequency), '')\n",
      [
        "       SET contact_number            = CASE WHEN 'contact_number' = ANY (v_cf) THEN NULLIF(TRIM(p_contact_number), '') ELSE contact_number END,\n",
        "           civil_status              = CASE WHEN 'civil_status' = ANY (v_cf) THEN NULLIF(TRIM(p_civil_status), '') ELSE civil_status END,\n",
        "           street                    = CASE WHEN 'address_line_1' = ANY (v_cf) THEN NULLIF(TRIM(p_address_line_1), '') ELSE street END,\n",
        "           barangay                  = CASE WHEN 'address_line_2' = ANY (v_cf) THEN NULLIF(TRIM(p_address_line_2), '') ELSE barangay END,\n",
        "           city                      = CASE WHEN 'city' = ANY (v_cf) THEN NULLIF(TRIM(p_city), '') ELSE city END,\n",
        "           mode_of_transportation    = CASE WHEN 'mode_of_transportation' = ANY (v_cf) THEN NULLIF(TRIM(p_mode_of_transportation), '') ELSE mode_of_transportation END,\n",
        "           travel_time_to_detachment = CASE WHEN 'travel_time_to_detachment' = ANY (v_cf) THEN NULLIF(TRIM(p_travel_time_to_detachment), '') ELSE travel_time_to_detachment END,\n",
        "           travel_time_home          = CASE WHEN 'travel_time_home' = ANY (v_cf) THEN NULLIF(TRIM(p_travel_time_home), '') ELSE travel_time_home END,\n",
        "           children_visit_frequency  = CASE WHEN 'children_visit_frequency' = ANY (v_cf) THEN NULLIF(TRIM(p_children_visit_frequency), '') ELSE children_visit_frequency END,\n",
        "           spouse_visit_frequency    = CASE WHEN 'spouse_visit_frequency' = ANY (v_cf) THEN NULLIF(TRIM(p_spouse_visit_frequency), '') ELSE spouse_visit_frequency END\n",
      ].join(''))
    t = once(t, "    p_had_changes,\n    COALESCE(p_changed_fields, '{}'::text[])\n  ) RETURNING id INTO v_id;\n", '    v_had,\n    v_cf\n  ) RETURNING id INTO v_id;\n')
    expect(NEW_STMT).toBe(t)
  })

  it('takes the lock as FOR NO KEY UPDATE, never FOR UPDATE, and keeps the ownership refusal after it', () => {
    expect(NEW_STMT).toContain('FOR NO KEY UPDATE')
    expect(NEW_STMT).not.toMatch(/FOR UPDATE/)
    expect(NEW_STMT.indexOf('FOR NO KEY UPDATE')).toBeLessThan(NEW_STMT.indexOf("RAISE EXCEPTION 'Not authorized for this employee'"))
  })

  it('keeps the signature (argument list byte for byte) and every other attribute, adding only lock_timeout', () => {
    const args = (stmt: string) => stmt.slice(0, stmt.indexOf('RETURNS uuid'))
    expect(args(NEW_STMT)).toBe(args(OLD_STMT))
    expect(NEW_STMT).toContain("LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s' AS $$")
  })

  it('re-asserts the ACL: revoked from PUBLIC, anon, authenticated, service_role, granted to authenticated and service_role only', () => {
    const sig = 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[])'
    expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon, authenticated, service_role;`)
    expect(NEW_MIGRATION).toContain(`GRANT EXECUTE ON FUNCTION ${sig} TO authenticated, service_role;`)
  })

  it('the header records the md5 of the body production holds and the rollback sed range of the old statement, computed here from the file', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('CREATE OR REPLACE FUNCTION public._old_site_norm_phone'))
    expect(header).toContain(`must equal ${md5(body(OLD_STMT))}`)
    const first = lineNumber(OLD_MIGRATION, HEADER)
    const last = first + OLD_STMT.replace(/\n$/, '').split('\n').length - 1
    expect(header).toContain(`sed -n '${first},${last}p' supabase/migrations/${OLD_NAME}`)
    expect(OLD_MIGRATION.split('\n')[last - 1]).toBe('$$;')
  })

  it('no migration between the old statement and this one, or after it, re-creates the function (only ACL statements mention it), except the Form tab one, the F6 one and the expected-address one (below)', () => {
    const others = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && f > OLD_NAME && f !== NEW_NAME && f !== FORM_TAB_NAME && f !== F6_NAME && f !== EXPECTED_NAME)
    for (const f of others) expect(read(f).includes(HEADER), `${f} re-creates submit_accessibility_report`).toBe(false)
  })

  it('the Form tab migration re-creates it with the same arguments, attributes and ACL, and its body adds the NULL = keep-the-locked-value block and the in-transaction form rules (arguments, attributes and ACL are unchanged)', () => {
    const formStmt = statement(read(FORM_TAB_NAME))
    const args = (stmt: string) => stmt.slice(0, stmt.indexOf('AS $$'))
    expect(args(formStmt)).toBe(args(NEW_STMT))
    const sig = 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[])'
    expect(read(FORM_TAB_NAME)).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon, authenticated, service_role;`)
    expect(read(FORM_TAB_NAME)).toContain(`GRANT EXECUTE ON FUNCTION ${sig} TO authenticated, service_role;`)
    expect(formStmt).toContain('FOR NO KEY UPDATE')
    expect(formStmt).not.toMatch(/FOR UPDATE/)
  })
})

// F6 (address check) re-creates it once more: the Form tab statement plus the shared option-list lock before the row lock, the open-case rules and the
// check record. Failure caught: a re-typed body that drops an invariant of the Form tab statement (Required / Hidden rules, the NULL = keep rule, the row
// lock, the ACL), a lock taken after the row lock (inverts the order against option_list_rename), a FOR UPDATE that queues behind an import chunk.
describe('submit_accessibility_report: the F6 statement is the Form tab statement plus its hunks only', () => {
  const F6_MIGRATION = read(F6_NAME)
  const F6_STMT = statement(F6_MIGRATION)
  const FORM_STMT = statement(read(FORM_TAB_NAME))
  const SIG = 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[])'
  // whole-line comments and blank lines carry no behaviour; the code of both statements is compared exactly
  const code = (s: string) => s.replace(/^[ \t]*--[^\n]*\n/gm, '').replace(/\n{2,}/g, '\n')

  it('equals the Form tab statement with exactly the F6 code hunks applied at their anchors', () => {
    let e = code(FORM_STMT)
    // R3 apply fix: the whitespace set is spelled with chr() (the apply tool decodes backslash-u escapes, so the applied text would differ from the file); the
    // same 25 code points, in the same order (a wrong or missing one would let a blank-only answer through, or strip a real character)
    const wsEscapes = /^  v_ws text := E'((?:\\u[0-9a-f]{4})+)';\n/m.exec(e)
    expect(wsEscapes).not.toBeNull()
    const wsCodes = wsEscapes![1].split(String.fromCharCode(92) + 'u').filter(Boolean).map((h) => parseInt(h, 16))
    expect(wsCodes).toHaveLength(25)
    e = once(e, wsEscapes![0], '  v_ws text := ' + wsCodes.map((c) => `chr(${c})`).join(' || ') + ';\n')
    e = once(e, '  v_civil text;\n', '  v_civil text;\n  v_case uuid;\n  v_at timestamptz;\n  v_pids uuid[];\n  v_pids2 uuid[];\n')
    // R2-B3: the linked profiles are locked before the employee row (the decision writers' order), and the linked ids are re-read under the row lock
    e = once(e, '  SELECT id, user_id, linked_user_ids, contact_number,',
      "  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));\n" +
      '  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_pids\n' +
      "    FROM public.employees pe, unnest(array_prepend(pe.user_id, COALESCE(pe.linked_user_ids, '{}'::uuid[]))) x\n" +
      '   WHERE pe.id = p_employee_id AND x IS NOT NULL;\n' +
      "  IF v_uid = ANY (COALESCE(v_pids, '{}'::uuid[])) THEN\n" +
      '    PERFORM 1 FROM public.profiles pr WHERE pr.id = ANY (v_pids) ORDER BY pr.id FOR NO KEY UPDATE;\n' +
      '  END IF;\n' +
      '  SELECT id, user_id, linked_user_ids, contact_number,')
    e = once(e, "    RAISE EXCEPTION 'Not authorized for this employee';\n  END IF;\n",
      "    RAISE EXCEPTION 'Not authorized for this employee';\n  END IF;\n" +
      '  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_pids2\n' +
      "    FROM unnest(array_prepend(v_emp.user_id, COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) x WHERE x IS NOT NULL;\n" +
      '  IF v_pids2 IS DISTINCT FROM v_pids THEN\n' +
      "    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';\n" +
      '  END IF;\n' +
      "  SELECT c.id INTO v_case FROM public.accessibility_address_cases c WHERE c.employee_id = p_employee_id AND c.status = 'open';\n" +
      '  IF v_case IS NOT NULL THEN\n    p_address_line_1 := NULL; p_address_line_2 := NULL; p_city := NULL;\n  END IF;\n')
    e = once(e, "v_ws), true, 'required', 'Line 1'),", "v_ws), v_case IS NULL, 'required', 'Line 1'),")
    e = once(e, "v_ws), true, 'optional', 'Line 2'),", "v_ws), v_case IS NULL, 'optional', 'Line 2'),")
    e = once(e, "v_ws), true, 'required', 'City'),", "v_ws), v_case IS NULL, 'required', 'City'),")
    // R1-B5 / R2-B2: an address key the report does not list as changed records the locked row's value, so the report row agrees with the check; resolved BEFORE the
    // Required check (a street or city cleared since the form loaded is refused, not filed blank)
    e = once(e, '  SELECT t.k, COALESCE(NULLIF(v_cfg',
      "  IF NOT 'address_line_1' = ANY (v_cf) THEN p_address_line_1 := v_emp.street; END IF;\n" +
      "  IF NOT 'address_line_2' = ANY (v_cf) THEN p_address_line_2 := v_emp.barangay; END IF;\n" +
      "  IF NOT 'city' = ANY (v_cf) THEN p_city := v_emp.city; END IF;\n" +
      '  SELECT t.k, COALESCE(NULLIF(v_cfg')
    e = once(e, '  ) RETURNING id INTO v_id;\n  RETURN v_id;',
      '  ) RETURNING id, submitted_at INTO v_id, v_at;\n' +
      '  PERFORM public._aac_record_check(v_id, p_employee_id, v_emp.street, v_emp.barangay, v_emp.city, v_case, v_at, v_uid);\n  RETURN v_id;')
    expect(code(F6_STMT)).toBe(e)
  })

  it('takes the shared option-list advisory lock BEFORE the row lock, and the row lock is FOR NO KEY UPDATE, never FOR UPDATE', () => {
    expect(F6_STMT).toContain("PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));")
    expect(F6_STMT.indexOf("pg_advisory_xact_lock_shared(hashtext('option_list'))")).toBeLessThan(F6_STMT.indexOf('FOR NO KEY UPDATE'))
    expect(F6_STMT).not.toMatch(/FOR UPDATE/)
    expect(F6_STMT.indexOf('FOR NO KEY UPDATE')).toBeLessThan(F6_STMT.indexOf("RAISE EXCEPTION 'Not authorized for this employee'"))
  })

  it('keeps the arguments, the attributes and the ACL of the Form tab statement', () => {
    const args = (stmt: string) => stmt.slice(0, stmt.indexOf('AS $$'))
    expect(args(F6_STMT)).toBe(args(FORM_STMT))
    expect(F6_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${SIG} FROM PUBLIC, anon, authenticated, service_role;`)
    expect(F6_MIGRATION).toContain(`GRANT EXECUTE ON FUNCTION ${SIG} TO authenticated, service_role;`)
  })
})

// R4-B2 re-creates it once more (the 16-argument form): the F6 statement plus three trailing DEFAULT NULL parameters and one refusal. Failure caught: a re-typed
// body that drops an F6 invariant (lock order, open-case rules, Required / Hidden rules, the check record); a signature that is not the F6 one plus the three
// defaults (the live app calls the 13-argument form by name, so a missing default breaks every filing); a left-behind 13-argument overload (named calls turn
// ambiguous); an ACL that is not re-issued on the new signature.
describe('submit_accessibility_report: the expected-address statement is the F6 statement plus its hunks only', () => {
  const EXP_MIGRATION = read(EXPECTED_NAME)
  const EXP_STMT = statement(EXP_MIGRATION)
  const F6_STMT = statement(read(F6_NAME))
  const SIG16 = 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[], text, text, text)'
  const SIG13 = 'public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[])'
  const code = (s: string) => s.replace(/^[ \t]*--[^\n]*\n/gm, '').replace(/\n{2,}/g, '\n')

  it('equals the F6 statement with exactly the three defaulted parameters, the stale-address refusal and the NULL-safe ownership test applied', () => {
    let e = code(F6_STMT)
    e = once(e, '  p_changed_fields            text[]\n) RETURNS uuid',
      '  p_changed_fields            text[],\n  p_expected_line_1           text DEFAULT NULL,\n  p_expected_line_2           text DEFAULT NULL,\n  p_expected_city             text DEFAULT NULL\n) RETURNS uuid')
    e = once(e, '    p_address_line_1 := NULL; p_address_line_2 := NULL; p_city := NULL;\n  END IF;\n',
      '    p_address_line_1 := NULL; p_address_line_2 := NULL; p_city := NULL;\n  END IF;\n' +
      '  IF v_case IS NULL\n' +
      '     AND (p_expected_line_1 IS NOT NULL OR p_expected_line_2 IS NOT NULL OR p_expected_city IS NOT NULL)\n' +
      "     AND COALESCE(p_changed_fields, ARRAY[]::text[]) && ARRAY['address_line_1', 'address_line_2', 'city'] THEN\n" +
      "    IF (p_expected_line_1 IS NOT NULL AND btrim(COALESCE(v_emp.street, ''), v_ws) IS DISTINCT FROM btrim(p_expected_line_1, v_ws))\n" +
      "       OR (p_expected_line_2 IS NOT NULL AND btrim(COALESCE(v_emp.barangay, ''), v_ws) IS DISTINCT FROM btrim(p_expected_line_2, v_ws))\n" +
      "       OR (p_expected_city IS NOT NULL AND btrim(COALESCE(v_emp.city, ''), v_ws) IS DISTINCT FROM btrim(p_expected_city, v_ws)) THEN\n" +
      "      RAISE EXCEPTION 'The form changed. Refresh the page and try again.';\n" +
      '    END IF;\n  END IF;\n')
    // R5-B1: the ownership refusal needs a positively TRUE match (a NULL element in linked_user_ids makes the old test NULL, which skipped the refusal)
    e = once(e, "  IF v_emp.user_id IS DISTINCT FROM v_uid\n     AND NOT (v_uid = ANY(COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) THEN\n",
      "  IF (v_emp.user_id IS NOT DISTINCT FROM v_uid\n      OR v_uid = ANY (COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) IS NOT TRUE THEN\n")
    expect(code(EXP_STMT)).toBe(e)
  })

  it('drops the 13-argument function and re-issues the ACL on the 16-argument one only', () => {
    expect(EXP_MIGRATION).toContain(`DROP FUNCTION IF EXISTS ${SIG13};`)
    expect(EXP_MIGRATION.indexOf('DROP FUNCTION')).toBeLessThan(EXP_MIGRATION.indexOf(HEADER))
    expect(EXP_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${SIG16} FROM PUBLIC, anon, authenticated, service_role;`)
    expect(EXP_MIGRATION).toContain(`GRANT EXECUTE ON FUNCTION ${SIG16} TO authenticated, service_role;`)
    expect(EXP_MIGRATION).not.toContain(`ON FUNCTION ${SIG13}`)
  })

  it('keeps the lock order and holds no literal backslash-u escape', () => {
    expect(EXP_STMT.indexOf("pg_advisory_xact_lock_shared(hashtext('option_list'))")).toBeLessThan(EXP_STMT.indexOf('FOR NO KEY UPDATE'))
    expect(EXP_STMT).not.toMatch(/FOR UPDATE/)
    expect(EXP_MIGRATION).not.toContain(String.fromCharCode(92) + 'u')
  })
})
