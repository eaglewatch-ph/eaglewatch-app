// lib/deployment-stats/stats-import-windows-body-parity.test.ts
//
// Migration 20261111100100 (PR gamma, part 1 of B) re-creates public._deployment_stat_event_rows(date, date) (~370 lines) and
// public.compute_deployment_stats(date) (~600 lines). A re-typed body silently drops whatever the live function had (the 20260825
// trap), so each new body must equal the LIVE latest body, 20261105120000's (20261108120100 only re-stamps the import and redefines
// neither), with EXACTLY the named hunks applied. The hunks are listed below as old text -> new text; each old text must occur exactly
// once in the old statement, so nothing else can drift. The statement includes its LANGUAGE / SECURITY / SET header lines, so a dropped
// SET fails here too (hard rules h28, h33); the REVOKE / GRANT lines are asserted separately.
//
// Part 2 (loan returns) is the C7 entry of COMPUTE_HUNKS: the compute section 1e hunk (d).
// The old v1 windows function must stay byte-identical (its md5 is pinned, and no migration after 20261105120000 may redefine it).
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const OLD_NAME = '20261105120000_stats_import_files_returns.sql'
const NEW_NAME = '20261111100100_stats_import_windows_loans.sql'
const OLD_MIGRATION = read(OLD_NAME)
const NEW_MIGRATION = read(NEW_NAME)

const CLOSE_TAG = '\n$$;\n'
const md5 = (s: string) => createHash('md5').update(s).digest('hex')

/** The whole `CREATE OR REPLACE FUNCTION ...` statement, attribute lines and both dollar-quote tags included. */
function functionStatement(sql: string, header: string): string {
  const start = sql.indexOf(header)
  expect(start, `${header} not found`).toBeGreaterThanOrEqual(0)
  expect(sql.indexOf(header, start + 1), `${header} is created twice in one file`).toBe(-1)
  const end = sql.indexOf(CLOSE_TAG, start)
  expect(end, 'closing dollar-quote line not found').toBeGreaterThan(start)
  return sql.slice(start, end + CLOSE_TAG.length)
}

/** The text between the opening and closing dollar-quote tags: what pg_proc.prosrc holds. */
function functionBody(stmt: string): string {
  const open = stmt.indexOf('AS $$')
  expect(open).toBeGreaterThanOrEqual(0)
  return stmt.slice(open + 'AS $$'.length, stmt.lastIndexOf('$$;'))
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

const EVENT_ROWS_HUNKS: Hunk[] = [
  {
    name: "E1 win reads v2",
    old: `    SELECT * FROM public._deployment_stat_import_windows()
  ), gm0 AS NOT MATERIALIZED (
`,
    new: `    -- v2 (20261111100100): one row per (window, span); a window is KEYED BY ITS END day (window_end), the day the sheet covers
    -- through, which is the run day unless set_roster_import_export_day() recorded an earlier one. run_day = the latest run day
    -- of the window. v1 (_deployment_stat_import_windows) is untouched and still read by the one-time return backfill.
    SELECT * FROM public._deployment_stat_import_windows_v2()
  ), gm0 AS NOT MATERIALIZED (
`,
  },
  {
    name: "E2 filed return span containment",
    old: `                THEN (SELECT max(w.run_day)
                        FROM win w, public.employees_status_audit fa`,
    new: `                THEN (SELECT max(w.window_end)
                        FROM win w, public.employees_status_audit fa`,
  },
  {
    name: "E3 adopter lookup and linked/unlinked key",
    old: `                THEN (SELECT min(o.run_day) FROM public.roster_import_runs o
                       WHERE o.ok AND o.finished_at IS NOT NULL AND o.run_day >= ir.run_day)
                ELSE i.run_day
           END AS import_run_day,
`,
    new: `                THEN public._import_run_window_key(ir.run_id)
                -- a settled run: its window key (END day); an unlinked row: its own run day
                ELSE CASE WHEN i.run_id IS NOT NULL THEN public._import_run_window_key(i.run_id) ELSE i.run_day END
           END AS import_run_day,
`,
  },
  {
    name: "E4 sel",
    old: `    SELECT DISTINCT w.run_day, w.window_start
      FROM win w, rng
     WHERE w.window_start <= w.run_day
       AND w.window_start <= rng.t
       AND w.run_day >= rng.f
`,
    new: `    SELECT DISTINCT w.window_end, w.window_start
      FROM win w, rng
     WHERE w.window_start <= w.window_end
       AND w.window_start <= rng.t
       AND w.window_end >= rng.f
`,
  },
  {
    name: "E5 c_ev n_days and join",
    old: `           (g.import_run_day - s.window_start + 1) AS n_days
      FROM gm g
      JOIN sel s ON s.run_day = g.import_run_day
`,
    new: `           (s.window_end - s.window_start + 1) AS n_days
      FROM gm g
      JOIN sel s ON s.window_end = g.import_run_day
`,
  },
  {
    name: "E6 r_inf window end",
    old: `           (au.changed_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, w.run_day, w.window_start,
           w.run_day AS eff_date
      FROM public.employees_status_audit au
      JOIN win w ON au.changed_at BETWEEN w.span_start AND w.span_end
      JOIN sel s ON s.run_day = w.run_day
`,
    new: `           (au.changed_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, w.window_end, w.window_start,
           w.run_day AS eff_date
      FROM public.employees_status_audit au
      JOIN win w ON au.changed_at BETWEEN w.span_start AND w.span_end
      JOIN sel s ON s.window_end = w.window_end
`,
  },
  {
    name: "E7 r_inf later window and ordering",
    old: `                        WHERE w2.run_day > w.run_day
                          AND au.changed_at BETWEEN w2.span_start AND w2.span_end)
`,
    new: `                        WHERE w2.window_end > w.window_end
                          AND au.changed_at BETWEEN w2.span_start AND w2.span_end)
`,
  },
  {
    name: "E7b r_inf order",
    old: `     ORDER BY au.id, w.run_day DESC
`,
    new: `     ORDER BY au.id, w.window_end DESC
`,
  },
  {
    name: "E8 r_fil window end",
    old: `           (g.moved_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, s.run_day, s.window_start,
           g.effective_date AS eff_date
      FROM gm g
      JOIN sel s ON s.run_day = g.import_run_day
`,
    new: `           (g.moved_at AT TIME ZONE 'Asia/Manila')::date AS audit_day, s.window_end, s.window_start,
           g.effective_date AS eff_date
      FROM gm g
      JOIN sel s ON s.window_end = g.import_run_day
`,
  },
  {
    name: "E9 r select list",
    old: `    SELECT q.event_key, q.movement_id, q.eff_date, q.guard_id, q.old_status, q.new_status, q.run_day, q.window_start,
`,
    new: `    SELECT q.event_key, q.movement_id, q.eff_date, q.guard_id, q.old_status, q.new_status, q.window_end, q.window_start,
`,
  },
  {
    name: "E9b from_day clamp",
    old: `                                 AND x.stat_day BETWEEN q.window_start AND q.run_day),
                               q.window_start)),
             q.run_day) AS from_day
`,
    new: `                                 AND x.stat_day BETWEEN q.window_start AND q.window_end),
                               q.window_start)),
             q.window_end) AS from_day
`,
  },
  {
    name: "E9c same-cycle band",
    old: `                          AND x.stat_day BETWEEN q.window_start - 14 AND q.run_day + 14
`,
    new: `                          AND x.stat_day BETWEEN q.window_start - 14 AND q.window_end + 14
`,
  },
  {
    name: "E10 d unit split",
    old: `           (10000 / (q.run_day - q.from_day + 1))
             + CASE WHEN k.i < 10000 % (q.run_day - q.from_day + 1) THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           q.run_day      AS import_run_day,
`,
    new: `           (10000 / (q.window_end - q.from_day + 1))
             + CASE WHEN k.i < 10000 % (q.window_end - q.from_day + 1) THEN 1 ELSE 0 END AS units,
           true           AS estimated,
           q.window_end   AS import_run_day,
`,
  },
  {
    name: "E10b d generate_series",
    old: `     CROSS JOIN LATERAL generate_series(0, q.run_day - q.from_day) AS k(i)
`,
    new: `     CROSS JOIN LATERAL generate_series(0, q.window_end - q.from_day) AS k(i)
`,
  },
]

const COMPUTE_HUNKS: Hunk[] = [
  {
    name: "C1 lock_timeout",
    old: `LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows          integer;
`,
    new: `LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '5s'
AS $$
DECLARE
  v_rows          integer;
`,
  },
  {
    name: "C2 declarations",
    old: `  v_window_start  date;
  v_awaiting      boolean;
`,
    new: `  v_window_start  date;
  v_window_end    date;
  v_first_run_day date;
  v_awaiting      boolean;
`,
  },
  {
    name: "C3 advisory lock",
    old: `BEGIN
  -- Idempotent recompute: only this day's app rows are replaced.`,
    new: `BEGIN
  -- One recompute of a day at a time (20261111100100): the runner's per-day calls after an import and the nightly cron both
  -- delete-then-insert this day, and two at once would insert the same rows twice (23505). The wait is bounded by this
  -- function's lock_timeout (5 s): a recompute that cannot start fails and is redone by the next call, never hangs.
  PERFORM pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || p_date, 0));

  -- Idempotent recompute: only this day's app rows are replaced.`,
  },
  {
    name: "C4 section 11 awaiting boundary",
    old: `    SELECT w.run_day, w.window_start, w.span_start, w.span_end
      INTO v_run_day, v_window_start, v_span_start, v_span_end
      FROM (SELECT iw.run_day, iw.window_start, min(iw.span_start) AS span_start, max(iw.span_end) AS span_end
              FROM _deployment_stat_import_windows() iw
             GROUP BY iw.run_day, iw.window_start) w
     WHERE w.run_day >= p_date
     ORDER BY w.run_day
`,
    new: `    -- 20261111100100: windows are keyed by their END day (window_end: the day the sheet covers through); run_day is the latest
    -- run day of the window, first_run_day the earliest.
    SELECT w.window_end, w.first_run_day, w.run_day, w.window_start, w.span_start, w.span_end
      INTO v_window_end, v_first_run_day, v_run_day, v_window_start, v_span_start, v_span_end
      FROM (SELECT iw.window_end, iw.first_run_day, iw.run_day, iw.window_start, min(iw.span_start) AS span_start, max(iw.span_end) AS span_end
              FROM _deployment_stat_import_windows_v2() iw
             GROUP BY iw.window_end, iw.first_run_day, iw.run_day, iw.window_start) w
     WHERE w.window_end >= p_date
     ORDER BY w.window_end
`,
  },
  {
    name: "C5 section 11 batch counts",
    old: `        FROM _deployment_stat_event_rows(v_window_start, v_run_day) e
       WHERE e.event_source = 'import'
         AND e.import_run_day = v_run_day;
    ELSE
      v_run_day := NULL;
`,
    new: `        FROM _deployment_stat_event_rows(v_window_start, v_window_end) e
       WHERE e.event_source = 'import'
         AND e.import_run_day = v_window_end;
    ELSE
      v_window_end := NULL;
      v_first_run_day := NULL;
      v_run_day := NULL;
`,
  },
  {
    name: "C6 section 11 state row",
    old: `    INSERT INTO deployment_stat_import_state (day, awaiting, run_day, window_start, batch_events, batch_returns, run_span_start, run_span_end, computed_at)
    VALUES (p_date, v_awaiting, v_run_day, v_window_start, v_batch_events, v_batch_returns, v_span_start, v_span_end, now())
    ON CONFLICT (day) DO UPDATE
      SET awaiting       = EXCLUDED.awaiting,
          run_day        = EXCLUDED.run_day,
          window_start   = EXCLUDED.window_start,
`,
    new: `    INSERT INTO deployment_stat_import_state (day, awaiting, run_day, window_start, window_end, first_run_day, batch_events, batch_returns, run_span_start, run_span_end, computed_at)
    VALUES (p_date, v_awaiting, v_run_day, v_window_start, v_window_end, v_first_run_day, v_batch_events, v_batch_returns, v_span_start, v_span_end, now())
    ON CONFLICT (day) DO UPDATE
      SET awaiting       = EXCLUDED.awaiting,
          run_day        = EXCLUDED.run_day,
          window_start   = EXCLUDED.window_start,
          window_end     = EXCLUDED.window_end,
          first_run_day  = EXCLUDED.first_run_day,
`,
  },
  {
    name: "C7 loan-return flip is filed (section 1e d)",
    old: `              BETWEEN a.changed_at - interval '2 minutes' AND a.changed_at + interval '2 minutes'
      )
    GROUP BY GROUPING SETS ((a.new_status), ());
`,
    new: `              BETWEEN a.changed_at - interval '2 minutes' AND a.changed_at + interval '2 minutes'
      )
      -- (d) the borrowed -> on_duty flip cron_return_due_borrowed performed (one transaction: now() is BOTH changed_at's DEFAULT and returned_at)
      AND NOT (a.old_status = 'borrowed' AND a.new_status = 'on_duty' AND a.changed_by IS NULL AND EXISTS (
        SELECT 1 FROM guard_movement_reports l
         WHERE l.guard_id = a.employee_id AND l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at))
    GROUP BY GROUPING SETS ((a.new_status), ());
`,
  },]

const EVENT_HEADER = 'CREATE OR REPLACE FUNCTION public._deployment_stat_event_rows('
const COMPUTE_HEADER = 'CREATE OR REPLACE FUNCTION public.compute_deployment_stats('
const V1_HEADER = 'CREATE OR REPLACE FUNCTION public._deployment_stat_import_windows()'

/** md5(prosrc) of v1 as 20261105120000 section 3c defines it (also asserted inside the migration's own postcondition). */
const V1_BODY_MD5 = 'd0d749ae01125ef8e40963b961c5584e'

// PR 4b migration D (20261118120300) is the one known successor of compute; stats-return-now-body-parity.test.ts pins its body
// against THIS migration's. Any other later migration that redefines compute still fails here.
const COMPUTE_SUCCESSOR = '20261118120300_stats_loan_return_filed.sql'
// the loan follow-ups (#1906 / #1908) replace compute once more; stats-return-now-body-parity.test.ts pins that body
const COMPUTE_SUCCESSOR_2 = '20261125120100_stats_loans_by_detachment.sql'

const migrationsAfterOld = readdirSync(MIGRATIONS)
  .filter((f) => f.endsWith('.sql') && f > OLD_NAME && f !== NEW_NAME)
  .sort()

describe('stats import windows (20261111100100): replaced bodies = the 20261105120000 body + the named hunks', () => {
  it('20261105120000 is still the LIVE latest definition: no other migration after it redefines a replaced or pinned function', () => {
    for (const f of migrationsAfterOld) {
      const sql = read(f)
      for (const header of [EVENT_HEADER, COMPUTE_HEADER, V1_HEADER]) {
        if ((f === COMPUTE_SUCCESSOR || f === COMPUTE_SUCCESSOR_2) && header === COMPUTE_HEADER) continue
        expect(sql.includes(header), `${f} redefines ${header}`).toBe(false)
      }
    }
  })

  for (const [label, header, hunks] of [
    ['_deployment_stat_event_rows', EVENT_HEADER, EVENT_ROWS_HUNKS],
    ['compute_deployment_stats', COMPUTE_HEADER, COMPUTE_HUNKS],
  ] as const) {
    describe(label, () => {
      const oldStmt = functionStatement(OLD_MIGRATION, header)
      const newStmt = functionStatement(NEW_MIGRATION, header)

      it('the new statement equals the old one with exactly the named hunks applied (nothing else drifted)', () => {
        expect(newStmt === applyHunks(oldStmt, hunks)).toBe(true)
      })

      it('every hunk new text is present in the new statement', () => {
        for (const h of hunks) expect(newStmt.includes(h.new), `hunk ${h.name}`).toBe(true)
      })

      it('the old statement is non-trivial (guards against an empty slice making the comparison vacuous)', () => {
        expect(functionBody(oldStmt).length).toBeGreaterThan(10_000)
      })
    })
  }

  it('event rows keep LANGUAGE sql STABLE SET search_path = public, INVOKER, and the service_role-only ACL', () => {
    const stmt = functionStatement(NEW_MIGRATION, EVENT_HEADER)
    expect(stmt).toContain('LANGUAGE sql\nSTABLE\nSET search_path = public\nAS $$')
    expect(stmt).not.toContain('SECURITY DEFINER')
    expect(NEW_MIGRATION).toContain(
      'REVOKE ALL ON FUNCTION public._deployment_stat_event_rows(date, date) FROM PUBLIC, anon, authenticated;\n' +
        'GRANT EXECUTE ON FUNCTION public._deployment_stat_event_rows(date, date) TO service_role;',
    )
  })

  it('compute keeps SECURITY DEFINER and search_path = public, gains lock_timeout = 5s, and keeps the service_role-only ACL', () => {
    const stmt = functionStatement(NEW_MIGRATION, COMPUTE_HEADER)
    expect(stmt).toContain("LANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = public\nSET lock_timeout = '5s'\nAS $$")
    expect(NEW_MIGRATION).toContain(
      'REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;\n' +
        'GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;',
    )
  })

  it('compute takes the per-day advisory lock as its FIRST statement', () => {
    const body = functionBody(functionStatement(NEW_MIGRATION, COMPUTE_HEADER))
    const afterBegin = body.slice(body.indexOf('\nBEGIN\n') + '\nBEGIN\n'.length)
    const firstStatement = afterBegin
      .split('\n')
      .filter((l) => l.trim() !== '' && !l.trim().startsWith('--'))[0]
    expect(firstStatement.trim()).toBe("PERFORM pg_advisory_xact_lock(hashtextextended('compute_deployment_stats:' || p_date, 0));")
  })

  it('the three new functions are service_role only, with pinned search_path, and the setter is SECURITY DEFINER', () => {
    for (const sig of ['public._import_run_window_key(bigint)', 'public._deployment_stat_import_windows_v2()']) {
      expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon, authenticated;\nGRANT EXECUTE ON FUNCTION ${sig} TO service_role;`)
    }
    expect(NEW_MIGRATION).toContain(
      'REVOKE EXECUTE ON FUNCTION public.set_roster_import_export_day(bigint, date) FROM PUBLIC, anon, authenticated;\n' +
        'GRANT  EXECUTE ON FUNCTION public.set_roster_import_export_day(bigint, date) TO service_role;',
    )
    const setter = functionStatement(NEW_MIGRATION, 'CREATE OR REPLACE FUNCTION public.set_roster_import_export_day(')
    expect(setter).toContain('SECURITY DEFINER\nSET search_path = public\nAS $$')
    for (const header of [
      'CREATE OR REPLACE FUNCTION public._import_run_window_key(',
      'CREATE OR REPLACE FUNCTION public._deployment_stat_import_windows_v2(',
    ]) {
      const stmt = functionStatement(NEW_MIGRATION, header)
      expect(stmt).toContain('STABLE\nSET search_path = public\nAS $$')
      expect(stmt).not.toContain('SECURITY DEFINER')
    }
  })

  it('the setter locks the run row before it checks the run, and its UPDATE re-checks that the run is not settled (R1-B1)', () => {
    const body = functionBody(functionStatement(NEW_MIGRATION, 'CREATE OR REPLACE FUNCTION public.set_roster_import_export_day('))
    // the read of the run is the first statement and takes the row lock: a finish_roster_import_run in flight on the same run
    // either commits first (the setter then sees it settled) or waits for the setter
    const firstSelect = /SELECT r\.run_day[\s\S]*?;/.exec(body)
    expect(firstSelect, 'the setter no longer starts with SELECT r.run_day ...').not.toBeNull()
    expect(firstSelect![0]).toMatch(/WHERE r\.run_id = p_run_id\s+FOR UPDATE;/)
    // belt and braces: the UPDATE itself refuses a settled run, and a missed row raises instead of passing silently
    const update = /UPDATE public\.roster_import_runs SET covered_through = p_export_day[\s\S]*?;/.exec(body)
    expect(update, 'the setter lost its UPDATE').not.toBeNull()
    expect(update![0]).toMatch(/WHERE run_id = p_run_id AND NOT \(ok AND finished_at IS NOT NULL\);/)
    expect(body).toMatch(/UPDATE public\.roster_import_runs[\s\S]*?;[^\n]*\n\s+IF NOT FOUND THEN[^\n]*\n\s+RAISE EXCEPTION[\s\S]*?USING ERRCODE = '22023';/)
    // the typo guard stays lock-free: it reads OTHER runs without FOR UPDATE
    const guard = /SELECT max\(coalesce\(o\.covered_through, o\.run_day\)\)[\s\S]*?;/.exec(body)
    expect(guard![0]).not.toContain('FOR UPDATE')
  })

  it('v1 _deployment_stat_import_windows() is untouched: not redefined here, body md5 pinned', () => {
    expect(NEW_MIGRATION.includes(V1_HEADER)).toBe(false)
    const v1 = functionBody(functionStatement(OLD_MIGRATION, V1_HEADER))
    expect(md5(v1)).toBe(V1_BODY_MD5)
    // the migration's own postcondition pins the same hash against the live pg_proc.prosrc
    expect(NEW_MIGRATION).toContain(`md5(v_v1.prosrc) <> '${V1_BODY_MD5}'`)
  })

  it('the event expansion and compute read v2 and never v1 any more', () => {
    for (const header of [EVENT_HEADER, COMPUTE_HEADER]) {
      const body = functionBody(functionStatement(NEW_MIGRATION, header))
      expect(body).toContain('_deployment_stat_import_windows_v2()')
      expect(/FROM (public\.)?_deployment_stat_import_windows\(\)/.test(body)).toBe(false)
    }
  })
})
