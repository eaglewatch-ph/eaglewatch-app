// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the hand-run rollback of the stats import-days change (PR #1604, docs/runbooks/2026-10-30-stats-import-days-rollback.sql).
//
// The rollback is NOT a migration: nothing in the pipeline ever runs it, so without this spec it would be exercised only the day
// somebody needs it. The arms below run the committed file itself against a throwaway Postgres and prove what the owner is promised:
//   * it runs cleanly TWICE, and the second run changes nothing (idempotent);
//   * every function, view, trigger, policy, grant, setting and comment in `public` is back to what the pre-migration world had
//     (compared LIVE against a snapshot taken before the two migrations ran, not against remembered hashes), and the ONLY
//     things left behind are the ones the script says it leaves on purpose (LEFT_BEHIND);
//   * deployment_stat_daily, recomputed by the restored function over the fixture, equals what the old function wrote on its own
//     (a control snapshot taken in the pre-migration world), and no row carries an estimated value;
//   * sheet and manual rows are untouched.
//
// FIXTURE. A minimal pre-migration world: only the tables and columns the old and new compute functions, the events view and the
// two migrations read, with the real column types, defaults and primary key of deployment_stat_daily. The PRE-MIGRATION OBJECTS
// ARE THE REAL ONES, sliced out of the migrations that created them (compute_deployment_stats from 20261012120100, the events view
// from 20260904110000, _reseed_employees_run from 20260812153000, the coverage view and client_group_for_detachment), and the
// template build refuses to go on unless their md5s equal the production ones the rollback script checks, so the fixture is
// provably the world the rollback is meant to restore. The data is the hand proof's (synthetic ids and names): eight guards, five
// movements filed under the roster-import actor (three carry the import's notes prefix, two do not: a person's resignation and a
// leave dated before the zero floor), a status-audit row, and one sheet and one manual stat row.
//
// CONTROLS. After the passing arm, each arm breaks the committed script in one way (a mutated copy, never the file) and must be
// caught: either by the script's own postcondition, or, with that stripped too, by this spec's check. A mutation that no longer
// matches exactly once throws, so a control cannot go quietly toothless.
//
// DETERMINISM. The control and the compare window end on a fixed date (2026-10-29). The migrations and the rollback script loop
// from the zero floor (2026-08-13) to "yesterday" by the server clock, so they also compute days after the fixed end; those days
// are outside the fixture's data and outside the comparison (the script's own postcondition still checks estimated = 0 on every
// row, and the old function must write them without error).
import fs from 'node:fs'
import { assert, slice } from './lib/kit.mjs'

const MIG1 = 'supabase/migrations/20261103140000_deployment_stats_import_spread.sql'
const MIG2 = 'supabase/migrations/20261103140100_reseed_awol_date_movements.sql'
const ROLLBACK = 'docs/runbooks/2026-10-30-stats-import-days-rollback.sql'

// Pre-migration sources: the migrations that last wrote each object.
const OLD_COMPUTE = slice('supabase/migrations/20261012120100_sub_detachments_snapshot.sql',
  'CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)', 'GRANT  EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;')
const OLD_VIEW = slice('supabase/migrations/20260904110000_deployment_stats_event_day_key.sql',
  'CREATE OR REPLACE VIEW public.v_deployment_stat_events', 'GRANT SELECT ON public.v_deployment_stat_events TO service_role;')
const OLD_RESEED = slice('supabase/migrations/20260812153000_reseed_files_movements.sql',
  'CREATE OR REPLACE FUNCTION public._reseed_employees_run(', '$function$;')
const OLD_COVERAGE = slice('supabase/migrations/20260817140000_v_deployment_stat_coverage.sql',
  'CREATE OR REPLACE VIEW public.v_deployment_stat_coverage', 'GRANT SELECT ON public.v_deployment_stat_coverage TO service_role;')
const CLIENT_GROUP = slice('supabase/migrations/20260817110000_compute_deployment_stats.sql',
  'CREATE OR REPLACE FUNCTION public.client_group_for_detachment(', '$$;')

const PROD_MD5 = {
  compute: '42b608e157a14bc779eabe5087b34fdd',
  view: '4828b15f3179e151068e331dcb732014',
  reseed: 'a90c7c33282d3f45976ea6e0137e6ad8',
}
const FIXED_END = '2026-10-29' // last day of the control and of the comparison window (the zero floor is 2026-08-13)
const FLOOR = '2026-08-13'

const U = (n) => `a7a7a7a7-0000-4000-8000-${String(n).padStart(12, '0')}`
const SYS = '00000000-0000-0000-0000-0000000005a5' // the roster-import actor the trigger and the backfill key on

// ---- the world before the two migrations ------------------------------------------------------------------------------------
const fixture = `
CREATE SCHEMA rbproof;

CREATE TABLE public.clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.detachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'operational',
  area text NOT NULL,
  city text NOT NULL,
  client_id uuid,
  start_date date,
  end_date date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'for_interview',
  detachment_id uuid,
  start_date date,
  end_date date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.employees_status_audit (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  employee_id uuid NOT NULL,
  old_status text,
  new_status text,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.employee_employment_episodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL,
  start_date date,
  end_date date,
  exit_reason text,
  detachment_id uuid,
  source text NOT NULL DEFAULT 'app',
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  exit_movement_id uuid
);
CREATE TABLE public.guard_movement_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by uuid NOT NULL,
  guard_id uuid NOT NULL,
  detachment_id uuid NOT NULL,
  movement_type text NOT NULL,
  effective_date date NOT NULL,
  expected_return date,
  notes text,
  review_status text NOT NULL DEFAULT 'pending',
  reviewed_at timestamptz,
  applied_to_status boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  prior_status text,
  desirable boolean,
  may_reapply boolean
);
CREATE TABLE public.guard_movement_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id uuid NOT NULL,
  op text NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now(),
  old_row jsonb,
  new_row jsonb,
  changed_fields text[]
);
CREATE TABLE public.demand_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL,
  snapshot_date date NOT NULL,
  req_reliever_4_1 numeric NOT NULL DEFAULT 0,
  req_reliever_6_1 numeric NOT NULL DEFAULT 0,
  actual_reliever integer NOT NULL DEFAULT 0,
  status_int integer NOT NULL DEFAULT 0,
  status_ojt integer NOT NULL DEFAULT 0,
  status_trg integer NOT NULL DEFAULT 0,
  status_201 integer NOT NULL DEFAULT 0,
  status_sus_rtb integer NOT NULL DEFAULT 0,
  status_sl integer NOT NULL DEFAULT 0,
  status_el integer NOT NULL DEFAULT 0,
  status_vl integer NOT NULL DEFAULT 0,
  status_susp integer NOT NULL DEFAULT 0,
  status_rtb integer NOT NULL DEFAULT 0,
  status_ptry_mtry integer NOT NULL DEFAULT 0,
  status_awol integer NOT NULL DEFAULT 0,
  status_other integer NOT NULL DEFAULT 0,
  pool_detachment_id uuid,
  pool_on_duty integer,
  pool_reg_ds integer,
  pool_reg_ns integer,
  pool_aug_ds integer,
  pool_aug_ns integer,
  pool_week_peak_ds integer,
  pool_week_peak_ns integer,
  pool_week_red integer
);
CREATE TABLE public.awol_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL,
  detachment_id uuid,
  current_notice_sequence smallint NOT NULL DEFAULT 0,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.kpi_daily_snapshots (
  kpi_key text NOT NULL,
  day date NOT NULL,
  value numeric,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kpi_key, day)
);
CREATE TABLE public.duty_extensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id uuid NOT NULL,
  submitted_by uuid NOT NULL,
  detachment_id uuid,
  work_date date NOT NULL,
  extension_hours numeric(5,2) NOT NULL,
  relief_arrived boolean NOT NULL DEFAULT false,
  review_status text NOT NULL DEFAULT 'pending',
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.unmanned_post_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL,
  work_date date NOT NULL,
  review_status text NOT NULL DEFAULT 'pending',
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expected_count integer NOT NULL DEFAULT 0,
  actual_count integer NOT NULL DEFAULT 0
);
CREATE TABLE public.biometric_violations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL,
  guard_id uuid NOT NULL,
  work_date date NOT NULL,
  violation_type text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.employee_offenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL,
  kind text NOT NULL,
  date_reported date,
  detachment_id uuid,
  source text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.accessibility_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL,
  submitted_by uuid NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  city text
);
CREATE TABLE public.app_settings (
  key text PRIMARY KEY,
  value text NOT NULL DEFAULT ''
);
-- the daily-streak feed the DTR module owns: empty here, so the old function's section 10 never fires (stub for the function it would call)
CREATE TABLE rbproof.dtr_streak_rows (guard_id uuid, detachment_id uuid, work_date date);
CREATE VIEW public.v_dtr_consecutive_streaks AS SELECT guard_id, detachment_id, work_date FROM rbproof.dtr_streak_rows;
CREATE FUNCTION public.compute_gds_without_dayoff(p_date date) RETURNS integer LANGUAGE sql STABLE AS $$ SELECT 0 $$;
${CLIENT_GROUP}

-- deployment_stat_daily as production has it (without 'estimated', which is the first thing the migration adds)
CREATE TABLE public.deployment_stat_daily (
  day        date        NOT NULL,
  metric_key text        NOT NULL,
  dim        text        NOT NULL DEFAULT '',
  value      numeric     NOT NULL,
  source     text        NOT NULL CHECK (source IN ('sheet', 'app', 'manual')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, metric_key, dim, source)
);

-- the objects the rollback must put back, each created by the migration that last wrote it
${OLD_COVERAGE}
${OLD_VIEW}
${OLD_COMPUTE}
${OLD_RESEED}
REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) TO service_role;

-- A catalogue snapshot of everything in public the rollback touches or must leave alone. Taken once before the migrations (rbproof.pre)
-- and again after the rollback, then compared as sets, so a restored object that differs in ANY of these ways is caught.
-- An ACL as a sorted list: the order of an aclitem[] carries no meaning (REVOKE + GRANT of the same privilege moves an entry to the
-- end), but its membership does, so it is compared as a set.
CREATE FUNCTION rbproof.acl(a aclitem[]) RETURNS text LANGUAGE sql IMMUTABLE AS $a$
  SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(a) x
$a$;
CREATE FUNCTION rbproof.objects() RETURNS TABLE (kind text, ident text, def text) LANGUAGE sql STABLE AS $f$
  SELECT 'function', p.oid::regprocedure::text,
         concat_ws(' | ', md5(p.prosrc), pg_get_function_result(p.oid), p.provolatile, p.prosecdef, p.proconfig, rbproof.acl(p.proacl), obj_description(p.oid, 'pg_proc'))
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'relation', c.oid::regclass::text,
         concat_ws(' | ', c.relkind, c.reloptions, rbproof.acl(c.relacl), obj_description(c.oid, 'pg_class'),
                   CASE WHEN c.relkind = 'v' THEN md5(pg_get_viewdef(c.oid)) END)
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'm')
  UNION ALL
  SELECT 'column', a.attrelid::regclass::text || '.' || a.attname,
         concat_ws(' | ', format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid))
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid AND c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'm')
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', k.conrelid::regclass::text || '.' || k.conname, pg_get_constraintdef(k.oid)
    FROM pg_constraint k WHERE k.connamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'trigger', t.tgrelid::regclass::text || '.' || t.tgname, pg_get_triggerdef(t.oid)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid AND c.relnamespace = 'public'::regnamespace WHERE NOT t.tgisinternal
  UNION ALL
  SELECT 'policy', p.tablename || '.' || p.policyname, concat_ws(' | ', p.cmd, p.roles, p.qual, p.with_check)
    FROM pg_policies p WHERE p.schemaname = 'public'
$f$;
`

// ---- data + the two snapshots (built once; every arm starts from a copy) ---------------------------------------------------
const template = `
-- fidelity: the old objects are the production ones the rollback script checks
DO $t$ DECLARE got text; BEGIN
  SELECT md5(prosrc) INTO got FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure;
  IF got <> '${PROD_MD5.compute}' THEN RAISE EXCEPTION 'fixture: old compute_deployment_stats md5 is %, production has ${PROD_MD5.compute}', got; END IF;
  SELECT md5(pg_get_viewdef('public.v_deployment_stat_events'::regclass)) INTO got;
  IF got <> '${PROD_MD5.view}' THEN RAISE EXCEPTION 'fixture: old v_deployment_stat_events md5 is %, production has ${PROD_MD5.view}', got; END IF;
  SELECT md5(prosrc) INTO got FROM pg_proc WHERE oid = 'public._reseed_employees_run(jsonb,boolean)'::regprocedure;
  IF got <> '${PROD_MD5.reseed}' THEN RAISE EXCEPTION 'fixture: old _reseed_employees_run md5 is %, production has ${PROD_MD5.reseed}', got; END IF;
END $t$;

INSERT INTO public.clients (id, name) VALUES ('${U(1)}', 'rbproof client');
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${U(2)}', 'rbproof det', 'NCR', 'Pgtap City', '${U(1)}', '2025-01-01');
INSERT INTO public.employees (id, status, detachment_id)
  SELECT ('a7a7a7a7-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid, 'on_duty', '${U(2)}' FROM generate_series(1, 8) n;
INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) VALUES
  ('${U(201)}', '${U(101)}', '${U(2)}', 'suspended',         '2026-10-14', 'acknowledged', '${SYS}', '2026-10-14 01:30+00', 'on_duty', 'Auto-filed by roster reseed - rb fixture 1', '2026-10-14 01:30+00'),
  ('${U(202)}', '${U(102)}', '${U(2)}', 'on_sick_leave',     '2026-10-21', 'acknowledged', '${SYS}', '2026-10-21 01:30+00', 'on_duty', 'Auto-filed by roster reseed - rb fixture 2', '2026-10-21 01:30+00'),
  ('${U(203)}', '${U(103)}', '${U(2)}', 'awol_unverified',   '2026-10-21', 'acknowledged', '${SYS}', '2026-10-21 01:31+00', 'on_duty', 'Auto-filed by roster reseed - rb fixture 3; effective date = sheet AWOL Date', '2026-10-21 01:31+00'),
  ('${U(204)}', '${U(104)}', '${U(2)}', 'resigned',          '2026-10-12', 'acknowledged', '${SYS}', '2026-10-12 02:00+00', 'on_duty', 'a person filed this', '2026-10-12 02:00+00'),
  ('${U(205)}', '${U(106)}', '${U(2)}', 'on_vacation_leave', '2026-08-05', 'acknowledged', '${SYS}', '2026-08-05 02:00+00', 'on_duty', 'before the floor', '2026-08-05 02:00+00');
INSERT INTO public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) VALUES ('${U(105)}', 'on_sick_leave', 'on_duty', NULL, '2026-10-21 01:20+00');
-- rows the old and the new function must both leave alone: a sheet row and a manual correction (negative, as corrections can be)
INSERT INTO public.deployment_stat_daily (day, metric_key, dim, value, source) VALUES
  ('2026-10-20', 'resigned', 'total', 3, 'sheet'),
  ('2026-10-20', 'resigned', 'total', -1, 'manual');

-- CONTROL: what the old function writes on its own, floor .. FIXED_END
DO $c$ DECLARE d date; BEGIN
  FOR d IN SELECT g::date FROM generate_series(DATE '${FLOOR}', DATE '${FIXED_END}', interval '1 day') g LOOP PERFORM public.compute_deployment_stats(d); END LOOP;
END $c$;
CREATE TABLE rbproof.ctl AS SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily;
CREATE TABLE rbproof.pre AS SELECT * FROM rbproof.objects();
`

// ---- the migrations (payload) and the rollback, whole and mutated --------------------------------------------------------------
const payload = `${fs.readFileSync(MIG1, 'utf8')}\n${fs.readFileSync(MIG2, 'utf8')}`
const RB = fs.readFileSync(ROLLBACK, 'utf8')

// A control mutates the script and must hit its target exactly once, or it would pass for the wrong reason.
const mutate = (sql, re, to, label) => {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${label}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const VERIFY_BLOCK = /DO \$verify_rollback\$[\s\S]*?\$verify_rollback\$;/
const noVerify = (sql) => mutate(sql, VERIFY_BLOCK, '', 'strip the postcondition')

// ---- what the arms assert ---------------------------------------------------------------------------------------------------
// The rollback keeps these on purpose (script header, "WHAT STAYS"): the three tables with everything on them, and the estimated column
// with its CHECK on deployment_stat_daily, inert. Anything else that is in the world now and was not in the pre-migration one is a leak.
const LEFT_TABLES = ['roster_import_runs', 'roster_import_movements', 'deployment_stat_import_state']
const tablesSql = LEFT_TABLES.map((t) => `'${t}'`).join(', ')
const LEFT_BEHIND = `(x.kind = 'relation' AND x.ident IN (${tablesSql}))
    OR (x.kind IN ('column', 'constraint', 'policy', 'trigger') AND split_part(x.ident, '.', 1) IN (${tablesSql}))
    OR (x.kind = 'column' AND x.ident = 'deployment_stat_daily.estimated')
    OR (x.kind = 'constraint' AND x.ident = 'deployment_stat_daily.deployment_stat_daily_estimated_check')`
const HEADLINE_LEFT_BEHIND = 5 // the three tables, the estimated column and its CHECK: each must really be there, not merely allowed

// Run the script, snapshot the result of run 1, run it again.
const rollbackTwice = (script) => `
${script}
CREATE TABLE rbproof.after1 AS SELECT day, metric_key, dim, value, source, estimated FROM public.deployment_stat_daily;
CREATE TABLE rbproof.objects1 AS SELECT * FROM rbproof.objects();
${script}
`

// Before the rollback: the new world really is different, so equality afterwards is not vacuous.
const preconditions = `
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE estimated > 0) > 0`, 'precondition: the new compute wrote no estimated rows, the fixture does not exercise the spread')}
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE day <= DATE '${FIXED_END}') > (SELECT count(*) FROM rbproof.ctl)`, 'precondition: the new compute wrote no more rows than the old one (no zero floor)')}
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) <> '${PROD_MD5.compute}'`, 'precondition: compute_deployment_stats is still the old one')}
${assert(`(SELECT count(*) FROM public.deployment_stat_import_state) > 0`, 'precondition: no import-state rows')}
${assert(`(SELECT count(*) FROM public.roster_import_movements) > 0`, 'precondition: the backfill recorded no import movements')}
`

// The rows of `selectSql` (one text column) must be none; the failure names the first few, so a red arm says WHAT differs.
const none = (selectSql, msg) => `DO $t$ DECLARE n int; r text; BEGIN
  SELECT count(*), string_agg(q.line, E'\\n  ' ORDER BY q.line) INTO n, r FROM (SELECT line FROM (${selectSql}) s(line) ORDER BY line LIMIT 8) q;
  IF n > 0 THEN RAISE EXCEPTION '${msg}:%', E'\\n  ' || r; END IF; END $t$;`

// Catalogue entries in a but not in b (optionally only those matching pred, a SQL condition on x), one text line each.
const diff = (a, b, pred = 'true') => `SELECT x.kind || ' ' || x.ident || ' => ' || coalesce(x.def, '')
  FROM (SELECT kind, ident, def FROM ${a} EXCEPT SELECT kind, ident, def FROM ${b}) x WHERE ${pred}`
// Rows of the first day-keyed select that are not in the second, one text line each.
const COLS = 'day, metric_key, dim, value, source'
const LIVE = `SELECT ${COLS} FROM public.deployment_stat_daily WHERE day <= DATE '${FIXED_END}'`
const CTL = `SELECT ${COLS} FROM rbproof.ctl`
const rowsOnlyIn = (a, b) => `SELECT r.day || ' ' || r.metric_key || ' [' || r.dim || '] ' || r.value || ' ' || r.source FROM ((${a}) EXCEPT (${b})) r`

const check = `
-- the catalogue: nothing differs from the pre-migration snapshot except the documented leftovers, and every leftover is present
${none(diff('rbproof.pre', 'rbproof.objects()'), 'a pre-migration object is missing or changed after the rollback')}
${none(diff('rbproof.objects()', 'rbproof.pre', `NOT (${LEFT_BEHIND})`), 'an object that did not exist before the migrations is still there')}
${assert(`(SELECT count(*) FROM (SELECT kind, ident FROM rbproof.objects() EXCEPT SELECT kind, ident FROM rbproof.pre) x
   WHERE (x.kind, x.ident) IN (('relation', 'roster_import_runs'), ('relation', 'roster_import_movements'), ('relation', 'deployment_stat_import_state'),
                               ('column', 'deployment_stat_daily.estimated'), ('constraint', 'deployment_stat_daily.deployment_stat_daily_estimated_check'))) = ${HEADLINE_LEFT_BEHIND}`,
  'a documented leftover (inert table, estimated column or its CHECK) is missing')}
-- the three restored objects by name, against the production md5s, so the live comparison above is not the only evidence
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) = '${PROD_MD5.compute}'`, 'compute_deployment_stats source is not the production one')}
${assert(`md5(pg_get_viewdef('public.v_deployment_stat_events'::regclass)) = '${PROD_MD5.view}'`, 'v_deployment_stat_events definition is not the production one')}
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public._reseed_employees_run(jsonb,boolean)'::regprocedure) = '${PROD_MD5.reseed}'`, '_reseed_employees_run source is not the production one')}
-- the numbers: the restored function reproduces the control on every fixture day, estimated values are gone
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE estimated <> 0) = 0`, 'a row still carries an estimated value')}
${none(rowsOnlyIn(LIVE, CTL), 'deployment_stat_daily has rows the old function does not write')}
${none(rowsOnlyIn(CTL, LIVE), 'deployment_stat_daily lacks rows the old function writes')}
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE source = 'sheet' AND day = DATE '2026-10-20' AND metric_key = 'resigned' AND value = 3) = 1
  AND (SELECT count(*) FROM public.deployment_stat_daily WHERE source = 'manual' AND day = DATE '2026-10-20' AND metric_key = 'resigned' AND value = -1) = 1`, 'a sheet or manual row was touched')}
-- idempotent: the second run changed nothing (rows, estimated values and every catalogue entry equal the state after run 1)
${none(`SELECT r.day || ' ' || r.metric_key || ' [' || r.dim || '] ' || r.value || ' ' || r.source || ' est ' || r.estimated
  FROM ((SELECT day, metric_key, dim, value, source, estimated FROM public.deployment_stat_daily EXCEPT SELECT * FROM rbproof.after1)
        UNION ALL (SELECT * FROM rbproof.after1 EXCEPT SELECT day, metric_key, dim, value, source, estimated FROM public.deployment_stat_daily)) r`, 'the second run changed deployment_stat_daily')}
${none(diff('rbproof.objects()', 'rbproof.objects1'), 'the second run changed the catalogue (added or altered)')}
${none(diff('rbproof.objects1', 'rbproof.objects()'), 'the second run changed the catalogue (removed)')}
`

// Re-run safety of the migration itself (R1-F1): its header promises that applying it again is harmless (a policy without
// DROP POLICY IF EXISTS first makes the second run fail). Run it a second time on top of the world both migrations built and require
// that it raises nothing and leaves every function, relation, column, constraint, trigger and policy of public exactly as it was.
const reapply = `
CREATE TABLE rbproof.applied1 AS SELECT * FROM rbproof.objects();
${fs.readFileSync(MIG1, 'utf8')}
${none(diff('rbproof.objects()', 'rbproof.applied1'), 're-applying the migration changed the catalogue (added or altered)')}
${none(diff('rbproof.applied1', 'rbproof.objects()'), 're-applying the migration changed the catalogue (removed)')}
`

// ---- controls: each breaks the committed script in ONE way and must be caught -------------------------------------------------
// Two kinds. Where the script's own postcondition should catch the break, the arm expects ITS error. Where the postcondition is
// stripped as well (noVerify), the break must be caught by THIS spec's check, which is what proves the check has teeth of its own.
// a restored compute that differs from the old one by a single comment line (same behaviour, different source)
const RB_DRIFTED_COMPUTE = mutate(RB, /-- Idempotent recompute: only this day's app rows are replaced\./, "-- Idempotent recompute: only this day's app rows are replaced (drifted).", 'drift the restored compute')
const RB_NO_RECOMPUTE = mutate(RB, /DO \$recompute\$[\s\S]*?\$recompute\$;/, '', 'drop the recompute loop')
const RB_KEEPS_TRIGGER = mutate(mutate(RB, /DROP TRIGGER IF EXISTS trg_roster_import_movement_record ON public\.guard_movement_reports;/, '', 'keep the trigger'),
  /DROP FUNCTION IF EXISTS public\.roster_import_movement_record\(\);/, '', 'keep the trigger function')
const RB_NO_VIEW_GRANT = mutate(RB, /GRANT SELECT ON public\.v_deployment_stat_events TO service_role;/, '', 'drop the view grant')
const RB_NOT_IDEMPOTENT = mutate(RB, /DROP FUNCTION IF EXISTS public\._deployment_stat_zero_floor\(\);/, 'DROP FUNCTION public._deployment_stat_zero_floor();', 'a DROP without IF EXISTS')

export default {
  fixture,
  template,
  payload,
  arms: [
    {
      name: 'the migration re-applies cleanly; the rollback runs twice cleanly, restores the old world, reproduces the old numbers and leaves only the documented leftovers',
      inject: preconditions + reapply + rollbackTwice(RB),
      check,
      expect: 'pass',
    },
    {
      name: 'control: its own postcondition bites (a leftover estimated value makes the script raise)',
      inject: `${preconditions}${RB}
INSERT INTO public.deployment_stat_daily (day, metric_key, dim, value, estimated, source) VALUES ('2026-09-01', 'rb_sabotage', '', 2, 1, 'manual');
${RB}`,
      expectError: 'still carry an estimated value',
    },
    {
      name: 'control: a DROP without IF EXISTS makes the second run fail (the idempotency check has teeth)',
      inject: preconditions + rollbackTwice(RB_NOT_IDEMPOTENT),
      expectError: 'function public._deployment_stat_zero_floor() does not exist',
    },
    {
      name: 'control: a restored compute that differs by one comment line is stopped by the postcondition inside the script',
      inject: preconditions + rollbackTwice(RB_DRIFTED_COMPUTE),
      expectError: 'compute_deployment_stats prosrc md5',
    },
    {
      name: 'control: a restored compute that differs by one comment line, without a postcondition, is caught by the catalogue comparison',
      inject: preconditions + rollbackTwice(noVerify(RB_DRIFTED_COMPUTE)),
      check,
      expectError: 'a pre-migration object is missing or changed after the rollback',
    },
    {
      name: 'control: without the trigger drop and without a postcondition, the leftover check catches it',
      inject: preconditions + rollbackTwice(noVerify(RB_KEEPS_TRIGGER)),
      check,
      expectError: 'an object that did not exist before the migrations is still there',
    },
    {
      name: 'control: without the view grant and without a postcondition, the catalogue comparison catches it',
      inject: preconditions + rollbackTwice(noVerify(RB_NO_VIEW_GRANT)),
      check,
      expectError: 'a pre-migration object is missing or changed after the rollback',
    },
    {
      name: 'control: without the recompute and without a postcondition, the estimated-value and row comparisons catch it',
      inject: preconditions + rollbackTwice(noVerify(RB_NO_RECOMPUTE)),
      check,
      expectError: 'a row still carries an estimated value',
    },
  ],
}
