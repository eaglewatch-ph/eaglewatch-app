// lib/deployment-stats/__tests__/cron-return-body-parity.test.ts
//
// Migration 20261118120200 replaces public.cron_return_due_borrowed() (live body: 20260603150100, ACL: 20260907100000). A re-typed body silently
// drops whatever the live function carried (the 20260825 trap, h33), so this pins what must NOT change (return type, language, SECURITY
// DEFINER, the PHT `v_today` line, the due-loan scan predicates, the ACL, the unrepeated schedule) and names the ONE deliberate header change
// (search_path public -> public, pg_temp). The new loop is pinned by marker strings: the pgTAP file supabase/tests/cron_return_due_borrowed_ownership.test.sql
// proves the behaviour, this file keeps the text that behaviour rests on (lock order, SKIP LOCKED, per-guard block) from drifting.
// Migration 20261122120000 (#1923) replaces the function again (the LATEST definition) with the same header, grants and loop plus the error
// report; the structural describes below run against ALL THREE, and the later describes pin what 20261122120000 and then 20261125120000 add.
// Migration 20261125120000 (loan follow-ups M1, #1908 / #1998) replaces it a third time (the LATEST definition): same header and grants, the restored
// branch also stores the link to the status-history row it wrote, and every run upserts its result into cron_run_results.
// Migration 20261201120000 (#2063) replaces it a fourth time (the LATEST definition): the body of 20261125120000 byte for byte plus a SEPARATE sub-block that
// upserts the run into cron_run_result_history (keyed by job_name + run_started_at) and trims this job's history rows older than 35 days.
// Migration 20261227100100 (expired-licence duty block, migration B) replaces it a fifth time (the LATEST definition): the body of 20261201120000 plus ONE
// sub-block around the restore (licence_grant_reversal_core before the UPDATE, a refusal (EWL01) takes the existing not_moved outcome); the header, grants
// and every marker pinned below are unchanged, and the describes below run against it as well.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { describe, it, expect } from 'vitest'

const read = (name: string) => readFileSync(join(process.cwd(), 'supabase/migrations', name), 'utf8')
const OLD = read('20260603150100_cron_return_due_borrowed.sql')
const NEW = read('20261118120200_cron_return_due_borrowed_ownership.sql')
const LATEST_NAME = '20261122120000_cron_return_due_borrowed_error_report.sql'
const LATEST = read(LATEST_NAME)
const ACL_MIGRATION = read('20260907100000_lock_down_security_definer_rpcs.sql')

const FN = 'public.cron_return_due_borrowed()'
const flat = (t: string) => t.replace(/\s+/g, ' ').trim()

/** The CREATE OR REPLACE statement: from its header up to and including the closing `$function$;`. */
function statement(sql: string): string {
  const start = sql.search(/create or replace function public\.cron_return_due_borrowed\(\)/i)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('$function$;', sql.toLowerCase().indexOf('as $function$', start))
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + '$function$;'.length)
}
const header = (stmt: string) => flat(stmt.slice(0, stmt.indexOf('$function$') + '$function$'.length))
const OLD_FN = statement(OLD)
const NEW_FN = statement(NEW)
const NEW_FLAT = flat(NEW_FN)
const LATEST_FN = statement(LATEST)
const LATEST_FLAT = flat(LATEST_FN)
const M1_NAME = '20261125120000_loan_return_status_audit_link.sql'
const M1 = read(M1_NAME)
const M1_FN = statement(M1)
const M1_FLAT = flat(M1_FN)
const M3_NAME = '20261201120000_cron_run_results_history.sql'
const M3 = read(M3_NAME)
const M3_FN = statement(M3)
const M3_FLAT = flat(M3_FN)
const B_NAME = '20261227100100_licence_posting_wired_paths.sql'
const B = read(B_NAME)
const B_FN = statement(B)
const B_FLAT = flat(B_FN)

describe('20261118120200: cron_return_due_borrowed header, carried from 20260603150100', () => {
  it('is identical to the old header except for the ONE deliberate change: search_path public -> public, pg_temp', () => {
    const expected = header(OLD_FN)
      .toLowerCase()
      .replace("set search_path to 'public'", "set search_path to 'public', 'pg_temp'")
    expect(header(NEW_FN).toLowerCase()).toBe(expected)
  })

  it('the later definitions (20261122120000, 20261125120000, 20261201120000, 20261227100100) carry the same header as 20261118120200, character for character', () => {
    expect(header(LATEST_FN)).toBe(header(NEW_FN))
    expect(header(M1_FN)).toBe(header(NEW_FN))
    expect(header(M3_FN)).toBe(header(NEW_FN))
    expect(header(B_FN)).toBe(header(NEW_FN))
  })

  it('keeps the return type, language and SECURITY DEFINER, and adds no other SET (no lock_timeout: the loop never waits)', () => {
    const h = header(NEW_FN).toLowerCase()
    expect(h).toContain('returns integer')
    expect(h).toContain('language plpgsql')
    expect(h).toContain('security definer')
    expect((h.match(/\bset\b/g) ?? []).length).toBe(1)
    expect(h).not.toContain('lock_timeout')
  })

  it('keeps the PHT `v_today` and the `v_count` declarations unchanged', () => {
    const decl = (stmt: string, name: string) => {
      const m = new RegExp(`\\b${name} [a-z]+ := [^;]*;`).exec(flat(stmt))
      expect(m, name).not.toBeNull()
      return m![0]
    }
    expect(decl(NEW_FN, 'v_today')).toBe(decl(OLD_FN, 'v_today'))
    expect(decl(NEW_FN, 'v_today')).toBe("v_today date := (now() at time zone 'Asia/Manila')::date;")
    expect(decl(NEW_FN, 'v_count')).toBe(decl(OLD_FN, 'v_count'))
    expect(decl(LATEST_FN, 'v_today')).toBe(decl(OLD_FN, 'v_today'))
    expect(decl(LATEST_FN, 'v_count')).toBe(decl(OLD_FN, 'v_count'))
    expect(decl(M1_FN, 'v_today')).toBe(decl(OLD_FN, 'v_today'))
    expect(decl(M1_FN, 'v_count')).toBe(decl(OLD_FN, 'v_count'))
    expect(decl(M3_FN, 'v_today')).toBe(decl(OLD_FN, 'v_today'))
    expect(decl(M3_FN, 'v_count')).toBe(decl(OLD_FN, 'v_count'))
    expect(decl(B_FN, 'v_today')).toBe(decl(OLD_FN, 'v_today'))
    expect(decl(B_FN, 'v_count')).toBe(decl(OLD_FN, 'v_count'))
  })

  it('still selects the due loans with the old predicates', () => {
    for (const p of [
      "movement_type = 'on_duty_borrowed'",
      "review_status = 'borrowed'",
      'returned_at IS NULL',
      'expected_return IS NOT NULL',
      'expected_return < v_today',
    ]) {
      expect(flat(OLD_FN).toLowerCase()).toContain(p.toLowerCase())
      expect(NEW_FLAT.toLowerCase()).toContain(p.toLowerCase())
      expect(LATEST_FLAT.toLowerCase()).toContain(p.toLowerCase())
      expect(M1_FLAT.toLowerCase()).toContain(p.toLowerCase())
      expect(M3_FLAT.toLowerCase()).toContain(p.toLowerCase())
    }
  })

  it('returns the number of loans stamped', () => {
    expect(NEW_FLAT).toContain('RETURN v_count;')
    expect(LATEST_FLAT).toContain('RETURN v_count;')
    expect(M1_FLAT).toContain('RETURN v_count;')
    expect(M3_FLAT).toContain('RETURN v_count;')
  })
})

describe.each([
  ['20261118120200', NEW],
  [LATEST_NAME.slice(0, 14), LATEST],
  [M1_NAME.slice(0, 14), M1],
  [M3_NAME.slice(0, 14), M3],
])('%s: grants and schedule', (_name, NEW) => {
  it('re-asserts EXECUTE for service_role only, with PUBLIC / anon / authenticated revoked', () => {
    expect(NEW).toContain(`REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC, anon, authenticated;`)
    expect(NEW).toContain(`GRANT EXECUTE ON FUNCTION ${FN} TO service_role;`)
    // the ACL it re-asserts is the one 20260907100000 set
    expect(ACL_MIGRATION).toMatch(/REVOKE EXECUTE ON FUNCTION public\.cron_return_due_borrowed\(\)\s+FROM PUBLIC, anon, authenticated;/)
    expect(ACL_MIGRATION).toMatch(/GRANT EXECUTE ON FUNCTION public\.cron_return_due_borrowed\(\)\s+TO service_role;/)
    expect(NEW).not.toMatch(/GRANT[^;]*cron_return_due_borrowed[^;]*\b(anon|authenticated|PUBLIC)\b/i)
  })

  it('does not repeat cron.schedule (the borrowed-auto-return job of 20260603150100 calls the function by name)', () => {
    expect(NEW).not.toMatch(/^\s*select\s+cron\.schedule/im)
    expect(OLD).toMatch(/cron\.schedule\(\s*'borrowed-auto-return'/)
    expect(OLD).toContain('select public.cron_return_due_borrowed();')
  })
})

describe.each([
  ['20261118120200', NEW_FLAT],
  [LATEST_NAME.slice(0, 14), LATEST_FLAT],
  [M1_NAME.slice(0, 14), M1_FLAT],
  [M3_NAME.slice(0, 14), M3_FLAT],
  [B_NAME.slice(0, 14), B_FLAT],
])('%s: the loop, pinned by marker strings', (_name, NEW_FLAT) => {
  const at = (needle: string) => {
    const i = NEW_FLAT.indexOf(needle)
    expect(i, needle).toBeGreaterThanOrEqual(0)
    return i
  }

  it('visits guards ORDER BY guard_id and locks loans ORDER BY m.id', () => {
    expect(NEW_FLAT).toContain('SELECT DISTINCT guard_id')
    expect(NEW_FLAT).toContain('ORDER BY guard_id LOOP')
    expect(NEW_FLAT).toContain('ORDER BY m.id FOR NO KEY UPDATE SKIP LOCKED')
  })

  it('locks the employee row first, then the loans, then asks the closed-store helper (B9), then writes', () => {
    const emp = at('FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED')
    const loans = at('ORDER BY m.id FOR NO KEY UPDATE SKIP LOCKED')
    const helper = at("public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_prior)")
    const restore = at("UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior")
    const stamp = at('UPDATE public.guard_movement_reports m SET returned_at = now()')
    const notice = at('INSERT INTO public.admin_notifications')
    expect(emp).toBeLessThan(loans)
    expect(loans).toBeLessThan(helper)
    expect(helper).toBeLessThan(restore)
    expect(restore).toBeLessThan(stamp)
    expect(stamp).toBeLessThan(notice)
    expect(NEW_FLAT.split('FOR NO KEY UPDATE SKIP LOCKED').length - 1).toBe(2)
  })

  it('collects the locked ids into an array, never count(*) .. FOR UPDATE, and skips a guard with a short or busy lock set', () => {
    expect(NEW_FLAT).toContain('v_ids := v_ids || l.id;')
    expect(NEW_FLAT).not.toMatch(/count\(\*\)[^;]*FOR (NO KEY )?UPDATE/i)
    expect(NEW_FLAT).toContain('IF cardinality(v_ids) < v_open THEN v_skipped := v_skipped + 1; CONTINUE;')
    expect(NEW_FLAT).toContain('IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE;')
    expect(NEW_FLAT).toContain("RAISE LOG 'cron_return_due_borrowed: % guard(s) skipped because a row was locked', v_skipped;")
  })

  it('applies the one return rule: sole loan, prior_status provable, the guard in the loan\'s state', () => {
    for (const c of [
      'cardinality(v_ids) = 1',
      "v_pstatus IS NOT NULL AND v_pstatus <> 'borrowed'",
      "v_cur_status = 'borrowed'",
      'v_cur_det IS NOT DISTINCT FROM COALESCE(v_to, v_prior)',
    ]) expect(NEW_FLAT).toContain(c)
    expect(NEW_FLAT).toContain("v_reason := 'several_loans'")
    expect(NEW_FLAT).toContain("v_reason := 'not_moved'")
  })

  it('handles each guard in its own exception block that rolls that guard back and only warns, with constant text and the guard id', () => {
    expect(NEW_FLAT).toContain('EXCEPTION WHEN OTHERS THEN')
    expect(NEW_FLAT).toContain("RAISE WARNING 'cron_return_due_borrowed: a guard was skipped after an error (guard id %)', g.guard_id;")
    expect(NEW_FLAT).not.toMatch(/SQLERRM/)
    // the count of one guard is added AFTER its block committed, so a rolled-back guard counts nothing
    expect(NEW_FLAT).toMatch(/END; v_count := v_count \+ v_blk; END LOOP;/)
    expect(NEW_FLAT).toContain('v_blk := 0; RAISE WARNING')
  })

  it('every RAISE EXCEPTION carries an explicit ERRCODE, none of them P0001', () => {
    const raises = NEW_FLAT.match(/RAISE EXCEPTION '[^']*'( USING ERRCODE = '[0-9A-Z]{5}')?/g) ?? []
    expect(raises.length).toBeGreaterThan(0)
    for (const r of raises) expect(r).toMatch(/USING ERRCODE = '(?!P0001)[0-9A-Z]{5}'/)
  })

  it('writes the notice of O17: kind, priority, constant text per reason, payload keys, registry kill switch', () => {
    expect(NEW_FLAT).toContain("r.source = 'admin' AND r.key = 'deployment.loan_return_check'")
    expect(NEW_FLAT).toContain('IF v_enabled IS TRUE THEN')
    expect(NEW_FLAT).toContain("VALUES ('deployment.loan_return_check', 'medium',")
    expect(NEW_FLAT).toContain("'employees', g.guard_id, 'unread', jsonb_build_object('guard_id', g.guard_id, 'guard_code', v_code, 'reason', v_reason, 'loans_closed', v_blk)")
    // the notice text is a constant per reason: no concatenation with a name
    const insert = NEW_FLAT.slice(NEW_FLAT.indexOf('INSERT INTO public.admin_notifications'), NEW_FLAT.indexOf('EXCEPTION WHEN OTHERS'))
    expect(insert).not.toMatch(/first_name|last_name|full_name|\|\|/)
  })

  it('seeds the registry kind (in-app, Deployment, medium, not routed via registry) and does not overwrite an owner change', () => {
    const seed = flat(NEW.slice(NEW.indexOf('INSERT INTO public.notification_registry'), NEW.indexOf('ON CONFLICT (source, key) DO NOTHING;') + 'ON CONFLICT (source, key) DO NOTHING;'.length))
    expect(seed).toContain("('admin', 'deployment.loan_return_check',")
    expect(seed).toContain("'Deployment', 'medium', true, true, ARRAY['in_app']::text[], false,")
    expect(seed).toContain('false, \'2026-11-18\')')
    expect(seed).toContain('"t":"class_admin","c":"deployment"')
  })
})

describe('20261122120000: the error report (#1923), pinned by marker strings', () => {
  const body = LATEST_FLAT
  const at = (needle: string) => {
    const i = body.indexOf(needle)
    expect(i, needle).toBeGreaterThanOrEqual(0)
    return i
  }

  it('counts every errored guard and keeps only the SQLSTATE of the first (never the message)', () => {
    expect(body).toContain('v_errors int := 0;')
    expect(body).toContain('IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF; v_errors := v_errors + 1;')
    expect(body).not.toMatch(/SQLERRM/)
    expect((body.match(/SQLSTATE/g) ?? []).length).toBeGreaterThanOrEqual(2)
  })

  it('logs once after the loop, constant text, then writes ONE notice in its own sub-block, then returns', () => {
    const loopEnd = at('v_count := v_count + v_blk; END LOOP;')
    const warn = at("RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;")
    const notice = at("VALUES ('deployment.loan_return_errors', 'high',")
    const ret = at('RETURN v_count;')
    expect(loopEnd).toBeLessThan(warn)
    expect(warn).toBeLessThan(notice)
    expect(notice).toBeLessThan(ret)
    expect(body).toContain('IF v_errors > 0 THEN')
    expect(body).toContain("r.source = 'admin' AND r.key = 'deployment.loan_return_errors'")
    expect(body).toContain('IF v_notice_on IS TRUE THEN')
    expect(body).toContain("RAISE WARNING 'cron_return_due_borrowed: the error notice could not be written';")
  })

  it('never raises after the loop (a RAISE EXCEPTION there would roll back the successful returns), and the notice carries no name or message', () => {
    expect(body.slice(at('IF v_errors > 0 THEN'))).not.toContain('RAISE EXCEPTION')
    const insert = body.slice(at("INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload) VALUES ('deployment.loan_return_errors'"))
    expect(insert.slice(0, insert.indexOf('END IF;'))).not.toMatch(/first_name|last_name|full_name|SQLERRM|\|\|/)
    expect(insert).toContain("jsonb_build_object('errors', v_errors, 'returned', v_count, 'skipped', v_skipped, 'first_sqlstate', v_first_state)")
  })

  it('seeds the registry kind (in-app, System, high, not routed via registry) without overwriting an owner change', () => {
    const seed = flat(LATEST.slice(LATEST.indexOf('INSERT INTO public.notification_registry'), LATEST.indexOf('ON CONFLICT (source, key) DO NOTHING;') + 'ON CONFLICT (source, key) DO NOTHING;'.length))
    expect(seed).toContain("('admin', 'deployment.loan_return_errors',")
    expect(seed).toContain("'System', 'high', true, true, ARRAY['in_app']::text[], false,")
    expect(seed).toContain('"t":"owner"')
  })

  it('is superseded only by 20261125120000, 20261201120000 and 20261227100100 (no other later migration redefines the function without updating this file)', () => {
    const names = readdirSync(join(process.cwd(), 'supabase/migrations')).filter((n) => n > LATEST_NAME && n !== M1_NAME && n !== M3_NAME && n !== B_NAME)
    for (const n of names) expect(read(n), n).not.toMatch(/create or replace function public\.cron_return_due_borrowed\(/i)
  })
})

describe('20261125120000: the link and the run result (#1908, #1998), pinned by marker strings', () => {
  const body = M1_FLAT
  const at = (needle: string) => {
    const i = body.indexOf(needle)
    expect(i, needle).toBeGreaterThanOrEqual(0)
    return i
  }

  it('keeps the 20261122120000 body apart from the link capture, the per-guard reset, the stamp column and the run-result block', () => {
    // every statement of the previous body is still present
    for (const needle of [
      "IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF; v_errors := v_errors + 1;",
      "RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;",
      "VALUES ('deployment.loan_return_errors', 'high',",
      "RAISE WARNING 'cron_return_due_borrowed: the error notice could not be written';",
      "VALUES ('deployment.loan_return_check', 'medium',",
    ]) expect(body).toContain(needle)
  })

  it('reads the high-water mark under the guard lock, right before the employees UPDATE, and the captured row right after it', () => {
    const lock = at('FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED')
    const mark = at('SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id;')
    const restore = at("UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior")
    const capture = at('FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id AND a.id > v_hwm;')
    const stamp = at('UPDATE public.guard_movement_reports m SET returned_at = now(), return_status_audit_id = v_link WHERE m.id = ANY (v_due_ids) AND m.returned_at IS NULL;')
    expect(lock).toBeLessThan(mark)
    expect(mark).toBeLessThan(restore)
    expect(restore).toBeLessThan(capture)
    expect(capture).toBeLessThan(stamp)
    expect(body).toContain('IF v_n IS DISTINCT FROM 1 OR v_flip IS NOT TRUE THEN')
    expect(body).toContain("USING ERRCODE = '55000'")
  })

  it("resets the link per guard (guard 1's value never reaches guard 2)", () => {
    expect(body).toContain('v_blk := 0; v_link := NULL;')
  })

  it('stamp-only branches write no link of their own: the only link variable is the one the restored branch captured', () => {
    expect((body.match(/return_status_audit_id = /g) ?? []).length).toBe(1)
  })

  it('upserts the run result AFTER the loop and BEFORE the error notice, in its own sub-block that never raises', () => {
    const loopEnd = at('v_count := v_count + v_blk; END LOOP;')
    const result = at("INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at) VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now())")
    const warn = at("RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow")
    const ret = at('RETURN v_count;')
    expect(loopEnd).toBeLessThan(result)
    expect(result).toBeLessThan(warn)
    expect(warn).toBeLessThan(ret)
    expect(body).toContain('ON CONFLICT (job_name) DO UPDATE')
    expect(body).toContain("RAISE WARNING 'cron_return_due_borrowed: the run result could not be written';")
    // the run-result sub-block catches everything and the function never raises after the loop (a RAISE EXCEPTION would roll back the returns)
    const afterLoop = body.slice(loopEnd)
    expect(afterLoop).not.toContain('RAISE EXCEPTION')
    expect(afterLoop).not.toMatch(/SQLERRM/)
  })

  it('writes the SQLSTATE of the first error only (never a message) and does not touch admin_notifications for the result', () => {
    const block = body.slice(body.indexOf('INSERT INTO public.cron_run_results'), body.indexOf("RAISE WARNING 'cron_return_due_borrowed: the run result could not be written';"))
    expect(block).not.toContain('admin_notifications')
    expect(block).toContain('v_first_state')
    expect(block).not.toMatch(/SQLERRM|first_name|last_name|full_name/)
  })

  it('is superseded only by 20261201120000 and 20261227100100 (no other later migration redefines the function without updating this file)', () => {
    const names = readdirSync(join(process.cwd(), 'supabase/migrations')).filter((n) => n > M1_NAME && n !== M3_NAME && n !== B_NAME)
    for (const n of names) expect(read(n), n).not.toMatch(/create or replace function public\.cron_return_due_borrowed\(/i)
  })
})

describe('20261201120000: one history row per run (#2063)', () => {
  const body = M3_FLAT
  const at = (needle: string) => {
    const i = body.indexOf(needle)
    expect(i, needle).toBeGreaterThanOrEqual(0)
    return i
  }
  /** The text between the $function$ markers, exactly as Postgres stores it in pg_proc.prosrc. */
  const prosrc = (stmt: string) => stmt.slice(stmt.indexOf('$function$') + '$function$'.length, stmt.lastIndexOf('$function$'))
  const md5 = (t: string) => createHash('md5').update(t).digest('hex')
  const HIST_UPSERT = 'INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at) VALUES'
  /** The body without the two #2063 sub-blocks (the preserve-before-overwrite copy and the history upsert, each from its comment to the END of its sub-block): what must leave the 20261125120000 body untouched. */
  const withoutHistoryBlock = (stmt: string) => {
    const withPreserve = prosrc(stmt)
    const pFrom = withPreserve.indexOf('  -- #2063: BEFORE the upsert below overwrites it')
    const pEndMarker = "    RAISE WARNING 'cron_return_due_borrowed: the previous run result could not be kept in the history';\n  END;\n\n"
    const pTo = withPreserve.indexOf(pEndMarker)
    expect(pFrom).toBeGreaterThan(0)
    expect(pTo).toBeGreaterThan(pFrom)
    const src = withPreserve.slice(0, pFrom) + withPreserve.slice(pTo + pEndMarker.length)
    const from = src.indexOf('\n  -- #2063: the same run, kept PER RUN in cron_run_result_history')
    const endMarker = "    RAISE WARNING 'cron_return_due_borrowed: the run history could not be written';\n  END;\n"
    const to = src.indexOf(endMarker)
    expect(from).toBeGreaterThan(0)
    expect(to).toBeGreaterThan(from)
    return src.slice(0, from) + src.slice(to + endMarker.length)
  }

  it('is the 20261125120000 body byte for byte (its cron_run_results sub-block included) plus the separate preserve and history sub-blocks', () => {
    expect(withoutHistoryBlock(M3_FN)).toBe(prosrc(M1_FN))
    // the live body before this migration: md5 of the M1 text, as the predecessor guard and the rollback runbooks name it
    expect(md5(prosrc(M1_FN))).toBe('48054993c23ea66314d87f1ef767a26d')
  })

  it('pins the md5 of the body the migration writes (the predecessor guard, the postcondition and the rollback runbooks name it)', () => {
    const m = md5(prosrc(M3_FN))
    expect(m).toBe('26bc2e2e802e4e48ed42e7fda75f4e6e')
    // the same value is in the guard and in the postcondition of the migration itself
    expect(M3.split(m).length - 1).toBeGreaterThanOrEqual(3)
  })

  it('keeps the cron_run_results upsert unchanged (conflict target job_name: a call that started on the old body writes the same row)', () => {
    expect(body).toContain("INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at) VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now()) ON CONFLICT (job_name) DO UPDATE")
    expect(body).not.toContain('ON CONFLICT (job_name, run_started_at) DO UPDATE SET run_started_at')
    expect((body.match(/INSERT INTO public\.cron_run_results /g) ?? []).length).toBe(1)
  })

  it('upserts the run into cron_run_result_history keyed by (job_name, run_started_at): a manual call writes its own row, a second call of one transaction updates it', () => {
    expect(body).toContain("INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at) VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now()) ON CONFLICT (job_name, run_started_at) DO UPDATE")
    // the start is never overwritten on conflict (it is the key)
    expect(body.slice(at(HIST_UPSERT))).not.toMatch(/SET run_started_at = EXCLUDED/)
    expect((body.match(/INSERT INTO public\.cron_run_result_history /g) ?? []).length).toBe(2) // the preserve copy and this upsert
    expect((body.match(new RegExp(HIST_UPSERT.replace(/[().]/g, '\\$&'), 'g')) ?? []).length).toBe(1)
  })

  it('writes the history in its OWN sub-block AFTER the cron_run_results one, so neither failure loses the other row', () => {
    const legacy = at('INSERT INTO public.cron_run_results')
    const legacyWarn = at("RAISE WARNING 'cron_return_due_borrowed: the run result could not be written';")
    const history = at(HIST_UPSERT)
    const historyWarn = at("RAISE WARNING 'cron_return_due_borrowed: the run history could not be written';")
    expect(legacy).toBeLessThan(legacyWarn)
    expect(legacyWarn).toBeLessThan(history)
    expect(history).toBeLessThan(historyWarn)
    // each sub-block opens with its own BEGIN and closes with its own EXCEPTION WHEN OTHERS (constant text, never the message)
    expect(body).toMatch(/BEGIN INSERT INTO public\.cron_run_results [^;]*; EXCEPTION WHEN OTHERS THEN RAISE WARNING 'cron_return_due_borrowed: the run result could not be written'; END;/)
    expect(body).toMatch(/BEGIN INSERT INTO public\.cron_run_result_history \(job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at\) VALUES .*? EXCEPTION WHEN OTHERS THEN RAISE WARNING 'cron_return_due_borrowed: the run history could not be written'; END;/)
  })

  it('copies the CURRENT cron_run_results row into the history BEFORE the cron_run_results upsert overwrites it, in its own never-raising sub-block (R3-B1: an old-body failing result is kept)', () => {
    const preserve = at('FROM public.cron_run_results r WHERE r.job_name = \'borrowed-auto-return\' ON CONFLICT (job_name, run_started_at) DO NOTHING;')
    const preserveWarn = at("RAISE WARNING 'cron_return_due_borrowed: the previous run result could not be kept in the history';")
    const legacy = at('INSERT INTO public.cron_run_results')
    const loopEnd = at('v_count := v_count + v_blk; END LOOP;')
    expect(loopEnd).toBeLessThan(preserve)
    expect(preserve).toBeLessThan(preserveWarn)
    expect(preserveWarn).toBeLessThan(legacy)
    expect(body).toMatch(/BEGIN LOCK TABLE public\.cron_run_results IN SHARE ROW EXCLUSIVE MODE; INSERT INTO public\.cron_run_result_history \(job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at\) SELECT r\.job_name, r\.run_started_at, r\.run_finished_at, r\.returned, r\.skipped, r\.errors, r\.first_sqlstate, r\.updated_at FROM public\.cron_run_results r WHERE r\.job_name = 'borrowed-auto-return' ON CONFLICT \(job_name, run_started_at\) DO NOTHING; EXCEPTION WHEN OTHERS THEN RAISE WARNING 'cron_return_due_borrowed: the previous run result could not be kept in the history'; END;/)
  })

  it('takes LOCK TABLE cron_run_results IN SHARE ROW EXCLUSIVE MODE first in the preserve sub-block (R5-B1): it waits for ANY in-flight old-body writer (insert or update, even with no committed row), then reads the committed row; the postcondition pins it', () => {
    const lock = 'LOCK TABLE public.cron_run_results IN SHARE ROW EXCLUSIVE MODE;'
    expect((body.match(/LOCK TABLE public\./g) ?? []).length).toBe(1)
    expect(body).not.toMatch(/FOR UPDATE ON CONFLICT/)
    // the lock is the FIRST statement of the preserve sub-block: BEGIN, then the lock, then the history copy
    expect(body).toContain(`BEGIN ${lock} INSERT INTO public.cron_run_result_history`)
    // after the guard loop, before the preserve copy and the legacy upsert (which it keeps out of the in-flight writer's way)
    expect(at(lock)).toBeGreaterThan(at('v_count := v_count + v_blk; END LOOP;'))
    expect(at(lock)).toBeLessThan(at('FROM public.cron_run_results r WHERE'))
    expect(at(lock)).toBeLessThan(at('INSERT INTO public.cron_run_results'))
    // the migration's own postcondition marker names the clause
    expect(M3).toContain("p.prosrc LIKE '%LOCK TABLE public.cron_run_results IN SHARE ROW EXCLUSIVE MODE;%FROM public.cron_run_results r WHERE r.job_name = ''borrowed-auto-return''%ON CONFLICT")
  })

  it('seeds the history from every existing cron_run_results row (ON CONFLICT DO NOTHING) right after the table is created, and checks it in the postcondition', () => {
    const code = M3.replace(/--.*$/gm, '')
    const create = code.indexOf('CREATE TABLE IF NOT EXISTS public.cron_run_result_history')
    const seed = code.indexOf('SELECT r.job_name, r.run_started_at, r.run_finished_at, r.returned, r.skipped, r.errors, r.first_sqlstate, r.updated_at\n  FROM public.cron_run_results r\nON CONFLICT (job_name, run_started_at) DO NOTHING;')
    expect(create).toBeGreaterThan(0)
    expect(seed).toBeGreaterThan(create)
    expect(seed).toBeLessThan(code.indexOf('CREATE OR REPLACE FUNCTION'))
    expect(code).toContain('a cron_run_results row has no matching cron_run_result_history row')
  })

  it('trims this job\'s history rows older than 35 days AFTER the history upsert, in a nested sub-block so a failed trim never loses the row just written', () => {
    const upsert = at('ON CONFLICT (job_name, run_started_at) DO UPDATE')
    const trim = at("DELETE FROM public.cron_run_result_history WHERE job_name = 'borrowed-auto-return' AND run_started_at < now() - interval '35 days';")
    const trimWarn = at("RAISE WARNING 'cron_return_due_borrowed: old run history could not be trimmed';")
    const outerWarn = at("RAISE WARNING 'cron_return_due_borrowed: the run history could not be written';")
    expect(upsert).toBeLessThan(trim)
    expect(trim).toBeLessThan(trimWarn)
    expect(trimWarn).toBeLessThan(outerWarn)
    // the DELETE is scoped to this job (never an unqualified delete), is the only DELETE, and never touches cron_run_results
    expect((body.match(/DELETE FROM public\./g) ?? []).length).toBe(1)
    expect(body).toMatch(/BEGIN DELETE FROM public\.cron_run_result_history [^;]*; EXCEPTION WHEN OTHERS THEN RAISE WARNING 'cron_return_due_borrowed: old run history could not be trimmed'; END; EXCEPTION WHEN OTHERS THEN RAISE WARNING 'cron_return_due_borrowed: the run history could not be written'; END;/)
  })

  it('still runs after the loop and before the error notice, and raises nothing after the loop (h14: constant text, no message)', () => {
    const loopEnd = at('v_count := v_count + v_blk; END LOOP;')
    const result = at('INSERT INTO public.cron_run_results')
    const history = at(HIST_UPSERT)
    const warn = at("RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow")
    expect(loopEnd).toBeLessThan(result)
    expect(history).toBeLessThan(warn)
    const afterLoop = body.slice(loopEnd)
    expect(afterLoop).not.toContain('RAISE EXCEPTION')
    expect(afterLoop).not.toMatch(/SQLERRM/)
  })

  it('changes nothing on cron_run_results (no ALTER, no key change, no comment, no grant) and creates the history table with the service_role-only ACL and RLS on', () => {
    const code = M3.replace(/--.*$/gm, '')
    expect(code).not.toMatch(/ALTER TABLE public\.cron_run_results\b/)
    expect(code).not.toMatch(/(?:REVOKE|GRANT)[^;]*ON TABLE public\.cron_run_results\b/)
    expect(code).not.toMatch(/COMMENT ON TABLE public\.cron_run_results\b/)
    expect(code).not.toMatch(/DROP CONSTRAINT/)
    expect(M3).toContain('CREATE TABLE IF NOT EXISTS public.cron_run_result_history (')
    expect(M3).toContain('PRIMARY KEY (job_name, run_started_at)')
    expect(M3).toContain('ALTER TABLE public.cron_run_result_history ENABLE ROW LEVEL SECURITY;')
    expect(M3).toContain('REVOKE ALL ON TABLE public.cron_run_result_history FROM PUBLIC, anon, authenticated;')
    expect(M3).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cron_run_result_history TO service_role;')
    expect(code).not.toMatch(/CREATE POLICY/i)
    // the predecessor guard is the first statement that is not a SET, before the table and the function
    expect(code.indexOf('$guard_run_results_history$')).toBeLessThan(code.indexOf('CREATE TABLE'))
    expect(code.indexOf('$guard_run_results_history$')).toBeLessThan(code.indexOf('CREATE OR REPLACE FUNCTION'))
  })

  it('has no in-flight-run check (the transition is compatible: an old-body call writes only the unchanged cron_run_results)', () => {
    const code = M3.replace(/--.*$/gm, '')
    expect(code).not.toMatch(/job_run_details|pg_stat_activity/)
  })

  it('is superseded only by 20261227100100 (no other later migration redefines the function without updating this file)', () => {
    const names = readdirSync(join(process.cwd(), 'supabase/migrations')).filter((n) => n > M3_NAME && n !== B_NAME)
    for (const n of names) expect(read(n), n).not.toMatch(/create or replace function public\.cron_return_due_borrowed\(/i)
  })
})

describe('20261227100100: the licence block around the restore (expired-licence duty block, migration B), the LATEST definition', () => {
  const prosrc = (stmt: string) => stmt.slice(stmt.indexOf('$function$') + '$function$'.length, stmt.lastIndexOf('$function$'))
  const md5 = (t: string) => createHash('md5').update(t).digest('hex')
  const at = (needle: string) => {
    const i = B_FLAT.indexOf(needle)
    expect(i, needle).toBeGreaterThanOrEqual(0)
    return i
  }
  /** B's body minus the licence sub-block (its comment, BEGIN, the ledger check, the EXCEPTION arm and END): what must leave the 20261201120000 body untouched. */
  const withoutLicenceBlock = (stmt: string) => {
    const src = prosrc(stmt)
    const from = src.indexOf('          -- expired-licence duty block: the nightly return is a reversal')
    const call = src.indexOf('          PERFORM public.licence_grant_reversal_core(', from)
    const callEnd = src.indexOf('\n', call) + 1
    const arm = src.indexOf("          EXCEPTION WHEN SQLSTATE 'EWL01' THEN")
    const armEnd = src.indexOf('          END;\n', arm) + '          END;\n'.length
    expect(from).toBeGreaterThan(0)
    expect(call).toBeGreaterThan(from)
    expect(arm).toBeGreaterThan(callEnd)
    // the sub-block's BEGIN sits between the comment and the PERFORM
    const begin = src.indexOf('          BEGIN\n', from)
    expect(begin).toBeGreaterThan(from)
    expect(begin).toBeLessThan(call)
    return src.slice(0, from) + src.slice(callEnd, arm) + src.slice(armEnd)
  }

  it('is the 20261201120000 body byte for byte (the #1923 error report, #1908 link, #1998 run result and #2063 history included) plus ONLY the licence sub-block', () => {
    expect(withoutLicenceBlock(B_FN)).toBe(prosrc(M3_FN))
  })

  it('keeps every marker the earlier latest definition pinned: the error report (#1923), the link and run result (#1908, #1998), the history row (#2063)', () => {
    for (const m of [
      'v_errors int := 0;',
      'IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF; v_errors := v_errors + 1;',
      "RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;",
      "VALUES ('deployment.loan_return_errors', 'high',",
      'v_link := NULL;',
      'return_status_audit_id = v_link',
      "SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id;",
      'INSERT INTO public.cron_run_results ',
      'INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at) VALUES',
      "DELETE FROM public.cron_run_result_history WHERE job_name = 'borrowed-auto-return' AND run_started_at < now() - interval '35 days';",
      'LOCK TABLE public.cron_run_results IN SHARE ROW EXCLUSIVE MODE;',
    ]) expect(B_FLAT, m).toContain(m)
    expect(B_FLAT).not.toMatch(/SQLERRM/)
  })

  it('asks the ledger BEFORE the restore, for the sole loan, as the nightly job (no actor, so no override), and takes the not_moved outcome on a refusal', () => {
    const ledger = at("PERFORM public.licence_grant_reversal_core(v_ids[1], NULL, g.guard_id, 'on_duty', v_prior, 'cron_return_due_borrowed', NULL);")
    const restore = at("UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior")
    const arm = at("EXCEPTION WHEN SQLSTATE 'EWL01' THEN v_reason := 'not_moved';")
    const stamp = at('UPDATE public.guard_movement_reports m SET returned_at = now()')
    expect(at('cardinality(v_ids) = 1')).toBeLessThan(ledger)
    expect(ledger).toBeLessThan(restore)
    expect(restore).toBeLessThan(arm)
    expect(arm).toBeLessThan(stamp)
    // only the licence refusal is absorbed here: the guard's own error block still counts every other failure
    expect((B_FLAT.match(/EXCEPTION WHEN SQLSTATE 'EWL01'/g) ?? []).length).toBe(1)
  })

  it('pins the md5 of the body the migration writes (its predecessor guard names the previous body 20261201120000 wrote)', () => {
    expect(md5(prosrc(M3_FN))).toBe('26bc2e2e802e4e48ed42e7fda75f4e6e')
    expect(md5(prosrc(B_FN))).toBe('50cac6d98cc1819ef5197bcfecc4fb2c')
    expect(B).toContain("('cron_return_due_borrowed', '26bc2e2e802e4e48ed42e7fda75f4e6e', '50cac6d98cc1819ef5197bcfecc4fb2c')")
  })

  it('re-asserts EXECUTE for service_role only, with PUBLIC / anon / authenticated revoked, and does not repeat cron.schedule', () => {
    expect(B).toContain(`REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC, anon, authenticated, service_role;`)
    expect(B).toContain(`GRANT EXECUTE ON FUNCTION ${FN} TO service_role;`)
    expect(B).not.toMatch(/GRANT[^;]*cron_return_due_borrowed[^;]*\b(anon|authenticated|PUBLIC)\b/i)
    expect(B).not.toMatch(/^\s*select\s+cron\.schedule/im)
  })

  it('is the latest definition of the function (no later migration redefines it without updating this file)', () => {
    const names = readdirSync(join(process.cwd(), 'supabase/migrations')).filter((n) => n > B_NAME)
    for (const n of names) expect(read(n), n).not.toMatch(/create or replace function public\.cron_return_due_borrowed\(/i)
  })
})

describe('docs/runbooks/2026-12-01-cron-run-results-history-rollback.sql (#2063): restores the 20261125120000 definition verbatim', () => {
  const RB = readFileSync(join(process.cwd(), 'docs/runbooks/2026-12-01-cron-run-results-history-rollback.sql'), 'utf8')

  it('its function statement equals 20261125120000\'s byte for byte (header, SET clauses, body)', () => {
    expect(statement(RB)).toBe(M1_FN)
  })

  it('names the md5 of both bodies in its guard and restores the one of 20261125120000 in its postcondition, with the service_role-only ACL', () => {
    const prosrc = (stmt: string) => stmt.slice(stmt.indexOf('$function$') + '$function$'.length, stmt.lastIndexOf('$function$'))
    const md5 = (t: string) => createHash('md5').update(t).digest('hex')
    expect(RB).toContain(md5(prosrc(M1_FN)))
    expect(RB).toContain(md5(prosrc(M3_FN)))
    expect(RB).toContain(`REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC, anon, authenticated;`)
    expect(RB).toContain(`GRANT EXECUTE ON FUNCTION ${FN} TO service_role;`)
    expect(RB.replace(/--.*$/gm, '')).not.toMatch(/CASCADE/i)
  })
})
