// lib/deployment-stats/stats-return-now-body-parity.test.ts
//
// Migration 20261125120100 (loan follow-ups M2, #1906 / #1908) re-creates public.compute_deployment_stats(date) (~650 lines). A re-typed body silently
// drops whatever the live function had (the 20260825 trap), so the new body must equal the LIVE latest body, 20261118120300's, with EXACTLY the two
// named hunks applied: C10 (section 1e hunk (d): a loan-return flip is filed when a loan NAMES it, return_status_audit_id = a.id, instead of the
// instant + actor inference) and C11 (section 1f inserts f.dim, so the loan figures also land per borrowing detachment). Each old text must occur
// exactly once in the old statement, so nothing else can drift. The statement includes its LANGUAGE / SECURITY / SET header lines, so a dropped SET fails
// here too (hard rules h28, h33); the REVOKE / GRANT lines, the helpers and the history functions are asserted separately.
//
// 20261118120300 (PR 4b migration D) in turn equals 20261111100100's body + its own two hunks (C8, C9); that older pin is kept below as the last describe
// of the first block, so the chain BASE -> D -> M2 is checked end to end. The first test of each pins that no other migration redefines compute.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')
const md5 = (t: string) => createHash('md5').update(t).digest('hex')

const BASE_NAME = '20261111100100_stats_import_windows_loans.sql'
const D_NAME = '20261118120300_stats_loan_return_filed.sql'
const M1_NAME = '20261125120000_loan_return_status_audit_link.sql'
const M2_NAME = '20261125120100_stats_loans_by_detachment.sql'
const BASE_MIGRATION = read(BASE_NAME)
const D_MIGRATION = read(D_NAME)
const M1_MIGRATION = read(M1_NAME)
const M2_MIGRATION = read(M2_NAME)

const CLOSE_TAG = '\n$$;\n'

/** The whole `CREATE OR REPLACE FUNCTION ...` statement, attribute lines and both dollar-quote tags included. */
function functionStatement(sql: string, header: string, closeTag = CLOSE_TAG): string {
  const start = sql.indexOf(header)
  expect(start, `${header} not found`).toBeGreaterThanOrEqual(0)
  expect(sql.indexOf(header, start + 1), `${header} is created twice in one file`).toBe(-1)
  const end = sql.indexOf(closeTag, start)
  expect(end, 'closing dollar-quote line not found').toBeGreaterThan(start)
  return sql.slice(start, end + closeTag.length)
}

type Hunk = { name: string; old: string; new: string }

function applyHunks(oldStmt: string, hunks: Hunk[]): string {
  let out = oldStmt
  for (const h of hunks) {
    const n = out.split(h.old).length - 1
    expect(n, `hunk ${h.name}: its old text must occur exactly once in the old statement`).toBe(1)
    out = out.replace(h.old, () => h.new)
  }
  return out
}

const COMPUTE_HEADER = 'CREATE OR REPLACE FUNCTION public.compute_deployment_stats('
const HELPER_REPLACE_HEADER = 'CREATE OR REPLACE FUNCTION public._deployment_stat_loan_day_counts('
const HELPER_HEADER = 'CREATE FUNCTION public._deployment_stat_loan_day_counts('
const BACKFILL_HEADER = 'CREATE OR REPLACE FUNCTION public._backfill_loan_figures('
const RECOMPUTE_HEADER = 'CREATE FUNCTION public._recompute_status_change_unfiled('

/** The section 1e `IF ... END IF;` block of a compute body (the status_change_unfiled insert), for the single-key recompute helper. */
function block1e(stmt: string): string {
  const start = stmt.indexOf('  IF p_date >= c_zero_floor OR EXISTS (\n    SELECT 1 FROM employees_status_audit')
  expect(start, 'section 1e block not found').toBeGreaterThanOrEqual(0)
  const endTok = '    GROUP BY GROUPING SETS ((a.new_status), ());\n  END IF;\n'
  const end = stmt.indexOf(endTok, start)
  expect(end).toBeGreaterThan(start)
  return stmt.slice(start, end + endTok.length)
}

const M2_HUNKS: Hunk[] = [
  {
    name: 'C10 a loan-return flip is filed when a loan names it (section 1e d)',
    old: `      -- (d) the borrowed -> on_duty flip of a loan return: cron_return_due_borrowed (no actor) or the actor who pressed Return now
      -- (gm_return_borrowed stamps returned_by = auth.uid() in the same transaction). One transaction: now() is BOTH changed_at's DEFAULT and
      -- returned_at. No foreign key on either actor column, so deleting the admin's account changes nothing here (20261118120300).
      AND NOT (a.old_status = 'borrowed' AND a.new_status = 'on_duty' AND EXISTS (
        SELECT 1 FROM guard_movement_reports l
         WHERE l.guard_id = a.employee_id AND l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at
           AND (a.changed_by IS NULL OR a.changed_by = l.returned_by)))
`,
    new: `      -- (d) the borrowed -> on_duty flip of a loan return: the loan NAMES it (guard_movement_reports.return_status_audit_id, written by
      -- gm_return_borrowed and by cron_return_due_borrowed in the transaction that flipped the guard, 20261125120000). An exact identity, no
      -- time or actor inference: an unrelated flip by the same actor at the same instant is no longer hidden (#1908).
      AND NOT EXISTS (SELECT 1 FROM guard_movement_reports l WHERE l.return_status_audit_id = a.id)
`,
  },
  {
    name: 'C11 section 1f inserts the detachment dim as well as the total',
    old: `  -- 1f. loans_started / loans_returned (20261118120300): the loans (on_duty_borrowed, review_status borrowed) that started on the day
  --     (effective_date) and that were returned on it (the PHT day of returned_at, whichever path stamped it: the nightly job or
  --     gm_return_borrowed). One 'total' row each, app-computed from dates already stored (so past days can be refilled by
  --     _backfill_loan_figures), exact (estimated 0), not import-fed. A loan started and returned on one day counts once in each.
  --     Zero rows from the zero floor on; before it only a day with at least one loan or return.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
  SELECT p_date, f.metric_key, 'total', f.value, 0, 'app'
  FROM public._deployment_stat_loan_day_counts(p_date) f;
`,
    new: `  -- 1f. loans_started / loans_returned (20261118120300, by borrowing detachment since 20261125120100): the loans (on_duty_borrowed,
  --     review_status borrowed) that started on the day (effective_date) and that were returned on it (the PHT day of returned_at, whichever
  --     path stamped it: the nightly job or gm_return_borrowed). One 'total' row each plus one row per borrowing detachment (dim det:<uuid>,
  --     det:none for a loan with no destination), app-computed from dates already stored (so past days can be refilled by
  --     _backfill_loan_figures), exact (estimated 0), not import-fed. A loan started and returned on one day counts once in each.
  --     Zero total rows from the zero floor on; before it only a day with at least one loan or return; detachment rows only when non-zero.
  ---------------------------------------------------------------------------
  INSERT INTO deployment_stat_daily (day, metric_key, dim, value, estimated, source)
  SELECT p_date, f.metric_key, f.dim, f.value, 0, 'app'
  FROM public._deployment_stat_loan_day_counts(p_date) f;
`,
  },
]

describe('loans by detachment (20261125120100): compute = the 20261118120300 body + the named hunks', () => {
  it('20261118120300 is still the predecessor: no other migration redefines compute', () => {
    const others = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql') && f > D_NAME && f !== M2_NAME)
      .sort()
    for (const f of others) {
      expect(read(f).includes(COMPUTE_HEADER), `${f} redefines ${COMPUTE_HEADER}`).toBe(false)
    }
  })

  const oldStmt = functionStatement(D_MIGRATION, COMPUTE_HEADER)
  const newStmt = functionStatement(M2_MIGRATION, COMPUTE_HEADER)

  it('the new statement equals the old one with exactly the named hunks applied (nothing else drifted)', () => {
    expect(newStmt).toBe(applyHunks(oldStmt, M2_HUNKS))
  })

  it('every hunk new text is present in the new statement, and the old inference is gone', () => {
    for (const h of M2_HUNKS) expect(newStmt.includes(h.new), `hunk ${h.name}`).toBe(true)
    expect(newStmt).not.toContain('a.changed_by = l.returned_by')
    expect(newStmt).not.toContain("l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at")
    expect(newStmt).not.toContain("SELECT p_date, f.metric_key, 'total', f.value, 0, 'app'")
  })

  it('the old statement is non-trivial (guards against an empty slice making the comparison vacuous)', () => {
    expect(oldStmt.length).toBeGreaterThan(30_000)
  })

  it('compute keeps SECURITY DEFINER, search_path = public, lock_timeout = 5s and the service_role-only ACL (h28, h33)', () => {
    expect(newStmt).toContain("LANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = public\nSET lock_timeout = '5s'\nAS $$")
    expect(M2_MIGRATION).toContain(
      'REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;\n' +
        'GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;',
    )
  })

  it('the header comment names the predecessor, the owner-go requirement and the order after M1', () => {
    const header = M2_MIGRATION.slice(0, M2_MIGRATION.indexOf('DO $require_m1$'))
    expect(header).toContain('20261118120300')
    expect(header).toMatch(/owner/i)
    expect(header).toContain('20261125120000')
    expect(M2_MIGRATION).toContain('apply 20261125120000 first')
  })

  it('the helper is DROPped and CREATEd (its OUT columns change), LANGUAGE sql STABLE with a pinned search_path, buckets by PHT and detachment, honours the zero floor; service_role only', () => {
    expect(M2_MIGRATION).toContain('DROP FUNCTION IF EXISTS public._deployment_stat_loan_day_counts(date);')
    expect(M2_MIGRATION).not.toContain(HELPER_REPLACE_HEADER)
    const stmt = functionStatement(M2_MIGRATION, HELPER_HEADER)
    expect(stmt).toContain('RETURNS TABLE (metric_key text, dim text, value numeric)')
    expect(stmt).toContain('LANGUAGE sql\nSTABLE\nSET search_path = public\nAS $$')
    expect(stmt).not.toContain('SECURITY DEFINER')
    expect(stmt).toContain("movement_type = 'on_duty_borrowed'")
    expect(stmt).toContain("review_status = 'borrowed'")
    expect(stmt).toContain('effective_date = p_date')
    expect(stmt).toContain("(returned_at AT TIME ZONE 'Asia/Manila')::date = p_date")
    expect(stmt).toContain("'det:none'")
    expect(stmt).toContain("'det:' || borrowed_to_detachment_id::text")
    expect(stmt).toContain('public._deployment_stat_zero_floor()')
    expect(stmt).toContain('WHERE v.n > 0')
    expect(stmt).toContain("'loans_started'")
    expect(stmt).toContain("'loans_returned'")
    expect(M2_MIGRATION).toContain(
      'REVOKE ALL ON FUNCTION public._deployment_stat_loan_day_counts(date) FROM PUBLIC, anon, authenticated;\n' +
        'GRANT EXECUTE ON FUNCTION public._deployment_stat_loan_day_counts(date) TO service_role;',
    )
  })

  it("the history function is SECURITY DEFINER with a pinned path, takes compute's per-day lock, writes the dim, touches only the two keys, service_role only", () => {
    const stmt = functionStatement(M2_MIGRATION, BACKFILL_HEADER)
    expect(stmt).toContain('SECURITY DEFINER\nSET search_path = public\nAS $$')
    expect(stmt).toContain("pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || d, 0))")
    expect(stmt).toContain("metric_key IN ('loans_started', 'loans_returned')")
    expect(stmt).toContain("SELECT d, f.metric_key, f.dim, f.value, 0, 'app'")
    expect(stmt).not.toContain('compute_deployment_stats(d)')
    expect(M2_MIGRATION).toContain(
      'REVOKE ALL ON FUNCTION public._backfill_loan_figures(date, date) FROM PUBLIC, anon, authenticated;\n' +
        'GRANT EXECUTE ON FUNCTION public._backfill_loan_figures(date, date) TO service_role;',
    )
  })

  it("the single-key recompute helper carries compute's section 1e block verbatim, under compute's lock, DEFINER with every SET, service_role only", () => {
    const stmt = functionStatement(M2_MIGRATION, RECOMPUTE_HEADER)
    expect(block1e(stmt)).toBe(block1e(newStmt))
    expect(stmt).toContain("SECURITY DEFINER\nSET search_path = public\nSET lock_timeout = '5s'\nAS $$")
    expect(stmt).toContain("pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || p_date, 0))")
    expect(stmt).toContain("metric_key = 'status_change_unfiled'")
    expect(stmt).not.toContain('compute_deployment_stats(p_date)')
    expect(M2_MIGRATION).toContain(
      'REVOKE ALL ON FUNCTION public._recompute_status_change_unfiled(date) FROM PUBLIC, anon, authenticated;\n' +
        'GRANT EXECUTE ON FUNCTION public._recompute_status_change_unfiled(date) TO service_role;',
    )
  })

  it('the history reruns the loan fill under a bounded lock and reconciles the classification difference set for those dates only', () => {
    expect(M2_MIGRATION).toContain("SET LOCAL lock_timeout = '10s'")
    expect(M2_MIGRATION).toContain('public._backfill_loan_figures(v_from, v_to)')
    expect(M2_MIGRATION).toContain('PERFORM public._recompute_status_change_unfiled(d);')
    expect(M2_MIGRATION).toContain('IS DISTINCT FROM')
    expect(M2_MIGRATION).not.toMatch(/PERFORM public\.compute_deployment_stats/)
  })

  it('the catalog-only postcondition checks the effect', () => {
    expect(M2_MIGRATION).toContain("p.prosrc LIKE '%l.return_status_audit_id = a.id%'")
    expect(M2_MIGRATION).toContain("p.prosrc NOT LIKE '%a.changed_by = l.returned_by%'")
    expect(M2_MIGRATION).toContain("'lock_timeout=5s'")
  })
})

describe('the older pin: 20261118120300 = the 20261111100100 body + C8 / C9 (still true, the chain is intact)', () => {
  it('20261111100100 was the newest definition before D: no migration in between redefines compute', () => {
    const between = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql') && f > BASE_NAME && f < D_NAME)
      .sort()
    for (const f of between) {
      expect(read(f).includes(COMPUTE_HEADER), `${f} redefines ${COMPUTE_HEADER}`).toBe(false)
    }
  })

  it("D's compute differs from the base body only inside section 1e hunk (d) and the new section 1f", () => {
    const base = functionStatement(BASE_MIGRATION, COMPUTE_HEADER)
    const d = functionStatement(D_MIGRATION, COMPUTE_HEADER)
    expect(base.length).toBeGreaterThan(30_000)
    expect(d.startsWith(base.slice(0, base.indexOf('  -- 1e. status_change_unfiled')))).toBe(true)
    expect(d).toContain('public._deployment_stat_loan_day_counts(p_date) f')
    expect(base).not.toContain('_deployment_stat_loan_day_counts')
  })
})

describe('loan follow-ups rollback runbook (docs/runbooks/2026-11-25-loan-followups-rollback.sql): restores the older bodies verbatim', () => {
  const RUNBOOK = readFileSync(join(process.cwd(), 'docs/runbooks/2026-11-25-loan-followups-rollback.sql'), 'utf8')
  const CRON_HEADER = 'CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()'
  const GM_HEADER = 'CREATE OR REPLACE FUNCTION public.gm_return_borrowed('
  const body = (stmt: string, open: string, close: string) => stmt.slice(stmt.indexOf(open) + open.length, stmt.lastIndexOf(close))

  it("its compute statement equals 20261118120300's, byte for byte (header lines, SETs, body)", () => {
    expect(functionStatement(RUNBOOK, COMPUTE_HEADER)).toBe(functionStatement(D_MIGRATION, COMPUTE_HEADER))
  })

  it("its backfill equals 20261118120300's, its helper equals it apart from CREATE (after the DROP), and it keeps neither M2 hunk", () => {
    expect(functionStatement(RUNBOOK, BACKFILL_HEADER)).toBe(functionStatement(D_MIGRATION, BACKFILL_HEADER))
    expect(functionStatement(RUNBOOK, HELPER_HEADER)).toBe(
      functionStatement(D_MIGRATION, HELPER_REPLACE_HEADER).replace(HELPER_REPLACE_HEADER, HELPER_HEADER),
    )
    expect(RUNBOOK).toContain('DROP FUNCTION IF EXISTS public._deployment_stat_loan_day_counts(date);')
    expect(functionStatement(RUNBOOK, COMPUTE_HEADER)).not.toContain('return_status_audit_id')
  })

  it("its cron statement equals 20261122120000's and its gm_return_borrowed equals 20261118120100's", () => {
    const cronOld = readFileSync(join(MIGRATIONS, '20261122120000_cron_return_due_borrowed_error_report.sql'), 'utf8')
    expect(functionStatement(RUNBOOK, CRON_HEADER, '$function$;')).toBe(functionStatement(cronOld, CRON_HEADER, '$function$;'))
    const gmOld = read('20261118120100_gm_return_borrowed.sql')
    expect(functionStatement(RUNBOOK, GM_HEADER)).toBe(functionStatement(gmOld, GM_HEADER))
  })

  it("its refusal and postcondition constants are the md5 of the M1 / M2 bodies and of the bodies it restores", () => {
    const m2Compute = body(functionStatement(M2_MIGRATION, COMPUTE_HEADER), 'AS $$', '$$;')
    const dCompute = body(functionStatement(D_MIGRATION, COMPUTE_HEADER), 'AS $$', '$$;')
    const m1Gm = body(functionStatement(M1_MIGRATION, GM_HEADER), 'AS $$', '$$;')
    const m1Cron = body(functionStatement(M1_MIGRATION, CRON_HEADER, '$function$;'), 'AS $function$', '$function$;')
    for (const text of [m2Compute, dCompute, m1Gm, m1Cron]) expect(RUNBOOK, md5(text)).toContain(md5(text))
  })

  it('its refusal also accepts the cron body of 20261201120000 (#2063: the per-run history table), which it restores over the same way and whose history table it drops before cron_run_results', () => {
    const m3Cron = body(functionStatement(read('20261201120000_cron_run_results_history.sql'), CRON_HEADER, '$function$;'), 'AS $function$', '$function$;')
    const guard = RUNBOOK.slice(RUNBOOK.indexOf('DO $guard_rollback$'), RUNBOOK.indexOf('$guard_rollback$;', RUNBOOK.indexOf('DO $guard_rollback$') + 10))
    expect(guard).toContain(md5(m3Cron))
    // the history table (20261201120000) goes before cron_run_results, never with CASCADE
    expect(RUNBOOK).toContain('DROP TABLE IF EXISTS public.cron_run_result_history;')
    expect(RUNBOOK.indexOf('DROP TABLE IF EXISTS public.cron_run_result_history;')).toBeLessThan(RUNBOOK.indexOf('DROP TABLE IF EXISTS public.cron_run_results;'))
    expect(RUNBOOK).toContain('DROP TABLE IF EXISTS public.cron_run_results;')
    expect(RUNBOOK).toContain("'cron_run_result_history still exists'")
  })

  it('it reconciles status_change_unfiled BEFORE the column drop, drops the guard before the column and the helper last, never with CASCADE', () => {
    const at = (needle: string) => {
      const i = RUNBOOK.indexOf(needle)
      expect(i, needle).toBeGreaterThanOrEqual(0)
      return i
    }
    const reconcile = at('DO $reverse_reconcile$')
    const dropTrigger = at('DROP TRIGGER IF EXISTS trg_guard_movement_reports_guard_return_audit_link')
    const dropTable = at('DROP TABLE IF EXISTS public.cron_run_results')
    const dropColumn = at('DROP COLUMN IF EXISTS return_status_audit_id')
    const dropHelper = at('DROP FUNCTION IF EXISTS public._recompute_status_change_unfiled(date);')
    const restoreCron = at(CRON_HEADER)
    expect(restoreCron).toBeLessThan(dropTable)
    expect(reconcile).toBeLessThan(dropTrigger)
    expect(dropTrigger).toBeLessThan(dropColumn)
    expect(dropTable).toBeLessThan(dropColumn)
    expect(dropColumn).toBeLessThan(dropHelper)
    expect(RUNBOOK.replace(/--.*$/gm, '')).not.toMatch(/CASCADE/i)
  })
})

describe('the pgTAP fill fixture runs the migration\'s history fill, not a variant', () => {
  const fillStatement = (sql: string) => {
    const start = sql.indexOf('WITH cand AS (')
    expect(start).toBeGreaterThanOrEqual(0)
    const endTok = 'INTO v_linked, v_amb_loans, v_amb_audits;'
    const end = sql.indexOf(endTok, start)
    expect(end).toBeGreaterThan(start)
    return sql.slice(start, end + endTok.length).replace(/\s+/g, ' ').trim()
  }
  it('supabase/tests/loan_followups.test.sql carries the same candidate / pair / update statement as M1 section 6', () => {
    const tap = readFileSync(join(process.cwd(), 'supabase/tests/loan_followups.test.sql'), 'utf8')
    expect(fillStatement(tap)).toBe(fillStatement(M1_MIGRATION))
  })
})

describe('return-now rollback runbook (docs/runbooks/2026-11-18-return-now-filed-rollback.sql): restores the 20261111100100 body verbatim', () => {
  const RUNBOOK_1118 = readFileSync(join(process.cwd(), 'docs/runbooks/2026-11-18-return-now-filed-rollback.sql'), 'utf8')

  it("its CREATE OR REPLACE compute_deployment_stats statement (header lines, SETs, body) equals 20261111100100's, byte for byte", () => {
    const oldStmt = functionStatement(BASE_MIGRATION, COMPUTE_HEADER)
    const runbookStmt = functionStatement(RUNBOOK_1118, COMPUTE_HEADER)
    expect(oldStmt.length).toBeGreaterThan(30_000)
    expect(runbookStmt).toBe(oldStmt)
  })

  it('it keeps neither D hunk (no helper call, no actor-equals-returned_by clause)', () => {
    const runbookStmt = functionStatement(RUNBOOK_1118, COMPUTE_HEADER)
    expect(runbookStmt).not.toContain('_deployment_stat_loan_day_counts')
    expect(runbookStmt).not.toContain('a.changed_by = l.returned_by')
  })
})
