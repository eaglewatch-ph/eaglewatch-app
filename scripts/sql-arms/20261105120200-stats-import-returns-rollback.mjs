// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the hand-run rollback of PR 3 (the roster import FILES its returns to duty): docs/runbooks/2026-11-05-stats-import-returns-rollback.sql.
// It runs the committed runbook itself, against a throwaway Postgres, AFTER a simulated LIVE import (B's _reseed_employees_run) and user edits, and proves:
//   * the restored function bodies, SET clauses, comments and grants are exactly what the pre-PR world had, the overdue view equals the snapshot taken
//     before migration A, and every object A/B added is gone (compared LIVE against a catalogue snapshot of the pre-PR world, with NO allowed leftovers);
//   * no system-filed return is left (live-filed, backfilled, edited and re-dated ones all went), and nothing that references one is silently deleted;
//   * deployment_stat_daily, recomputed by the restored functions over the same data, equals what the pre-PR world gives (a CONTROL: the same live import
//     run by the OLD import function inside a sub-transaction that is rolled back, its numbers kept);
//   * it runs TWICE and the second run changes nothing; the documented view FALLBACK works; mutated copies of the runbook are caught.
//
// STATUS. First executed by the runner on 2026-11-05 (s11): fixed then were the three FK refusal strings (the runbook names the table without
// its schema) and the template's JIT cost (SET jit = off below). The runbook was also executed on the dedicated verify stack (real schema, A and B
// applied) inside rolled-back transactions: with and without data, twice in a row, the FK refusal, the fallback view.
//
// FIXTURE. The pre-PR world is the one of 20261031120200-stats-import-days-rollback.mjs (imported, not retyped), widened by what A and B read and write:
// the employees columns the import touches, every column of v_overdue_movements, the status-audit and movement-audit triggers (real bodies), and the
// tables with a foreign key into guard_movement_reports (the scan must find them from pg_constraint, one of them is unknown to the runbook).
import fs from 'node:fs'
import old from './20261031120200-stats-import-days-rollback.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIG1 = 'supabase/migrations/20261103140000_deployment_stats_import_spread.sql'
const MIG2 = 'supabase/migrations/20261103140100_reseed_awol_date_movements.sql'
const MIGA = 'supabase/migrations/20261105120000_stats_import_files_returns.sql'
const MIGB = 'supabase/migrations/20261105120100_reseed_files_returns.sql'
const ROLLBACK = 'docs/runbooks/2026-11-05-stats-import-returns-rollback.sql'
const OVERDUE = 'supabase/migrations/20260610160000_overdue_view_recognize_deployed_ao_returns.sql'
const RB = fs.readFileSync(ROLLBACK, 'utf8')

const FLOOR = '2026-08-13'
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`
const U = (n) => `a7a7a7a7-0000-4000-8000-${String(n).padStart(12, '0')}`
const SYS = '00000000-0000-0000-0000-0000000005a5'
const PERSON = 'c1c1c1c1-0000-4000-8000-000000000001'

// every column of the overdue view, from the migration that wrote it: the fixture gives guard_movement_reports the ones it lacks (as text)
const OVERDUE_VIEW = slice(OVERDUE, 'CREATE OR REPLACE VIEW public.v_overdue_movements AS', 'ALTER VIEW public.v_overdue_movements SET')
const VIEW_COLS = OVERDUE_VIEW.split('\nFROM guard_movement_reports m')[0].replace('CREATE OR REPLACE VIEW public.v_overdue_movements AS\nSELECT', '').split(',').map((c) => c.trim())
const HAVE = ['id', 'submitted_by', 'guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'review_status', 'reviewed_at', 'applied_to_status',
  'created_at', 'prior_status', 'reviewer_id', 'updated_at', 'borrowed_to_detachment_id', 'duplicate_of', 'prior_detachment_id', 'resulting_movement_id', 'exit_sub_reason']
const EXTRA_COLS = VIEW_COLS.filter((c) => !HAVE.includes(c)).map((c) => `ADD COLUMN ${c} text`).join(', ')

const fixture = `${old.fixture}
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
ALTER TABLE public.employees
  ADD COLUMN employee_type text, ADD COLUMN guard_code text, ADD COLUMN full_name text, ADD COLUMN previous_guard_codes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN birth_date date, ADD COLUMN height_feet int, ADD COLUMN height_inches int, ADD COLUMN gender text, ADD COLUMN civil_status text,
  ADD COLUMN religion text, ADD COLUMN educational_attainment text, ADD COLUMN contact_number text, ADD COLUMN email text, ADD COLUMN street text,
  ADD COLUMN city text, ADD COLUMN sss_number text, ADD COLUMN bir_tin text, ADD COLUMN philhealth_prn text, ADD COLUMN atm_number text,
  ADD COLUMN with_atm boolean NOT NULL DEFAULT false, ADD COLUMN net_worth numeric;
ALTER TABLE public.employee_employment_episodes ADD COLUMN guard_code text;
ALTER TABLE public.guard_movement_reports
  ADD COLUMN reviewer_id uuid, ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN borrowed_to_detachment_id uuid,
  ADD COLUMN prior_detachment_id uuid, ADD COLUMN exit_sub_reason text,
  ADD COLUMN duplicate_of uuid REFERENCES public.guard_movement_reports (id) ON DELETE SET NULL,
  ADD COLUMN resulting_movement_id uuid REFERENCES public.guard_movement_reports (id) ON DELETE SET NULL,
  ${EXTRA_COLS};
ALTER TABLE public.awol_cases ADD COLUMN closing_movement_id uuid REFERENCES public.guard_movement_reports (id);
CREATE TABLE public.deployment_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), movement_id uuid NOT NULL REFERENCES public.guard_movement_reports (id) ON DELETE CASCADE);
CREATE TABLE public.guard_movement_transition_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), movement_id uuid NOT NULL REFERENCES public.guard_movement_reports (id) ON DELETE CASCADE);
-- a table the runbook has never heard of: the scan must find it from pg_constraint
CREATE TABLE public.rb_unknown_child (id serial PRIMARY KEY, movement_id uuid REFERENCES public.guard_movement_reports (id));
-- the audit triggers of production (snapshot_guard_movement, log_employee_status_change), shortened
CREATE FUNCTION public.snapshot_guard_movement() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $f$
BEGIN
  IF (TG_OP = 'INSERT') THEN INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, new_row) VALUES (NEW.id, 'insert', auth.uid(), to_jsonb(NEW)); RETURN NEW;
  ELSIF (TG_OP = 'UPDATE') THEN INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, old_row, new_row, changed_fields) VALUES (NEW.id, 'update', auth.uid(), to_jsonb(OLD), to_jsonb(NEW), ARRAY['x']); RETURN NEW;
  ELSE INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, old_row) VALUES (OLD.id, 'delete', auth.uid(), to_jsonb(OLD)); RETURN OLD; END IF;
END $f$;
CREATE TRIGGER trg_guard_movement_audit AFTER INSERT OR DELETE OR UPDATE ON public.guard_movement_reports FOR EACH ROW EXECUTE FUNCTION public.snapshot_guard_movement();
CREATE FUNCTION public.log_employee_status_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $f$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN INSERT INTO public.employees_status_audit (employee_id, old_status, new_status, changed_by) VALUES (NEW.id, OLD.status, NEW.status, auth.uid()); END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER trg_employees_status_audit AFTER UPDATE OF status ON public.employees FOR EACH ROW EXECUTE FUNCTION public.log_employee_status_change();
CREATE FUNCTION public._reseed_exit_date(p_status text, p_start_date date, p_resigned date, p_dismissed date, p_backed_out date, p_awol date) RETURNS date
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path TO 'public' AS $f$
  SELECT CASE WHEN p_status = ANY (ARRAY['resigned','dismissed','backout','awol_permanent','deceased'])
              THEN greatest(p_resigned, p_dismissed, p_backed_out, p_awol) END $f$;
${OVERDUE_VIEW}
REVOKE ALL ON public.v_overdue_movements FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.v_overdue_movements TO authenticated, service_role;
GRANT SELECT, UPDATE ON public.guard_movement_reports TO authenticated;
-- the catalogue snapshot of old.fixture, widened: column comments and indexes
CREATE FUNCTION rbproof.objects2() RETURNS TABLE (kind text, ident text, def text) LANGUAGE sql STABLE AS $f$
  SELECT o.kind, o.ident, o.def FROM rbproof.objects() o WHERE o.kind <> 'column'
  UNION ALL
  SELECT 'column', a.attrelid::regclass::text || '.' || a.attname,
         concat_ws(' | ', format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), col_description(a.attrelid, a.attnum))
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid AND c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'm')
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'index', i.tablename || '.' || i.indexname, i.indexdef FROM pg_indexes i WHERE i.schemaname = 'public'
$f$;
`

// ---- the world before the PR: main (SPREAD + RESEED applied), a few guards, one historical run, the control ---------------------------
// P = the live import: guard 1 goes OUT, 3/4/5 come BACK (an assignment order, a borrowed return, an AWOL return), 6 comes back with no detachment
// (skipped, stays inferred), 2 is unchanged.
const P = JSON.stringify([
  { guard_code: 'RB1', status: 'on_sick_leave' }, { guard_code: 'RB2', status: 'on_duty' }, { guard_code: 'RB3', status: 'on_duty' },
  { guard_code: 'RB4', status: 'borrowed', detachment_id: U(3) }, { guard_code: 'RB5', status: 'on_duty' }, { guard_code: 'RB6', status: 'on_duty' },
])
const template = `
-- The throwaway database has no planner statistics, so every statistics expansion is costed above jit_above_cost and JIT-compiled
-- (~150 ms a call): MIG1's recompute and the control below (85 days x 7 expansions each) then took ~60 s apiece and the template hit the
-- 60 s session cap. These arms prove logic, not speed: compile nothing in this session.
SET jit = off;
INSERT INTO public.clients (id, name) VALUES ('${U(1)}', 'rbproof client');
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES
  ('${U(2)}', 'rbproof det 1', 'NCR', 'Pgtap City', '${U(1)}', '2025-01-01'), ('${U(3)}', 'rbproof det 2', 'NCR', 'Pgtap City', '${U(1)}', '2025-01-01');
INSERT INTO public.employees (id, employee_type, guard_code, full_name, status, detachment_id, start_date) VALUES
  ('${U(101)}', 'guard', 'RB1', 'rb one',   'on_duty',          '${U(2)}', '2025-01-01'),
  ('${U(102)}', 'guard', 'RB2', 'rb two',   'on_duty',          '${U(2)}', '2025-01-01'),
  ('${U(103)}', 'guard', 'RB3', 'rb three', 'on_vacation_leave','${U(2)}', '2025-01-01'),
  ('${U(104)}', 'guard', 'RB4', 'rb four',  'suspended',        '${U(2)}', '2025-01-01'),
  ('${U(105)}', 'guard', 'RB5', 'rb five',  'awol_unverified',  '${U(2)}', '2025-01-01'),
  ('${U(106)}', 'guard', 'RB6', 'rb six',   'on_sick_leave',    NULL,      '2025-01-01'),
  ('${U(107)}', 'guard', 'RB7', 'rb seven', 'on_duty',          '${U(2)}', '2025-01-01'),
  ('${U(108)}', 'guard', 'RB8', 'rb eight', 'borrowed',         '${U(2)}', '2025-01-01');
-- one historical import run (the movements it filed on 2026-10-21) and two returns it applied without filing them (they are inferred, the backfill files them)
INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, applied_to_status, prior_status, notes, created_at) VALUES
  ('${U(201)}', '${U(103)}', '${U(2)}', 'on_vacation_leave', '2026-10-21', 'acknowledged', '${SYS}', '2026-10-21 01:30+00', true, 'on_duty', 'Auto-filed by roster reseed - rb 1', '2026-10-21 01:30+00'),
  ('${U(202)}', '${U(104)}', '${U(2)}', 'suspended',         '2026-10-21', 'acknowledged', '${SYS}', '2026-10-21 01:30+00', true, 'on_duty', 'Auto-filed by roster reseed - rb 2', '2026-10-21 01:30+00'),
  ('${U(203)}', '${U(105)}', '${U(2)}', 'awol_unverified',   '2026-10-21', 'acknowledged', '${SYS}', '2026-10-21 01:31+00', true, 'on_duty', 'Auto-filed by roster reseed - rb 3', '2026-10-21 01:31+00'),
  ('${U(204)}', '${U(106)}', '${U(2)}', 'on_sick_leave',     '2026-10-21', 'acknowledged', '${SYS}', '2026-10-21 01:31+00', true, 'on_duty', 'Auto-filed by roster reseed - rb 4', '2026-10-21 01:31+00');
INSERT INTO public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) VALUES
  ('${U(107)}', 'on_sick_leave', 'on_duty',  NULL, '2026-10-21 01:20+00'),
  ('${U(108)}', 'awol_unverified', 'borrowed', NULL, '2026-10-21 01:21+00');

${fs.readFileSync(MIG1, 'utf8')}
${fs.readFileSync(MIG2, 'utf8')}

-- the world as production is just before this PR: its catalogue, the view as an operator would capture it before applying A
CREATE TABLE rbproof.pre2 AS SELECT * FROM rbproof.objects2();
CREATE TABLE rbproof.viewdef_snapshot AS SELECT pg_get_viewdef('public.v_overdue_movements'::regclass) AS def;
CREATE TABLE rbproof.ctl (day date, metric_key text, dim text, value numeric, source text);
-- CONTROL: the pre-PR numbers for the same data AND the same live import. The import runs through the OLD function in a sub-transaction (a single
-- transaction cannot make a run start before its own chunk, so the run is moved back 5 minutes), the stats are computed floor..today, the numbers
-- leave through the exception detail, and the sub-transaction rolls every row back.
DO $ctl$
DECLARE
  d date; v_run bigint; v_json jsonb; v_msg text; v_detail text;
BEGIN
  BEGIN
    v_run := public.begin_roster_import_run();
    UPDATE public.roster_import_runs SET started_at = started_at - interval '5 minutes' WHERE run_id = v_run;
    PERFORM public._reseed_employees_run('${P}'::jsonb, true);
    PERFORM public.finish_roster_import_run(v_run, true);
    FOR d IN SELECT g::date FROM generate_series(DATE '${FLOOR}', ${TODAY}, interval '1 day') g LOOP PERFORM public.compute_deployment_stats(d); END LOOP;
    SELECT jsonb_agg(to_jsonb(s)) INTO v_json FROM (SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily) s;
    RAISE EXCEPTION 'rbproof-control' USING DETAIL = v_json::text;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
    IF v_msg <> 'rbproof-control' THEN RAISE; END IF;
  END;
  INSERT INTO rbproof.ctl SELECT (x ->> 'day')::date, x ->> 'metric_key', x ->> 'dim', (x ->> 'value')::numeric, x ->> 'source' FROM jsonb_array_elements(v_detail::jsonb) x;
END $ctl$;
${assert(`(SELECT count(*) FROM rbproof.ctl WHERE metric_key LIKE 'movement%') > 0`, 'fixture: the control has no movement numbers')}
`

// ---- the arm bodies -----------------------------------------------------------------------------------------------------------------------
const payload = `${fs.readFileSync(MIGA, 'utf8')}\n${fs.readFileSync(MIGB, 'utf8')}`

// A LIVE import after A and B: separate top-level statements are separate transactions, like the runner's begin / chunk / touch / finish.
const liveImport = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
CREATE TABLE rbproof.live_run AS SELECT public.begin_roster_import_run() AS run_id;
SELECT (public._reseed_employees_run('${P}'::jsonb, true) -> 'movements' ->> 'filed') AS out_filed;
SELECT public.touch_roster_import_run(run_id) FROM rbproof.live_run;
SELECT public.finish_roster_import_run(run_id, true) FROM rbproof.live_run;
`
// User edits on filed returns, as a signed-in session role: a notes edit that keeps the prefix, a re-date, and a cancel the lifecycle guard refuses.
const edits = `
DO $edits$
DECLARE v3 uuid; v4 uuid; refused boolean := false;
BEGIN
  SELECT m.id INTO v3 FROM public.guard_movement_reports m JOIN public.roster_import_movements p ON p.movement_id = m.id WHERE m.guard_id = '${U(103)}' AND p.status_audit_id IS NOT NULL AND m.notes NOT LIKE '%backfilled%';
  SELECT m.id INTO v4 FROM public.guard_movement_reports m JOIN public.roster_import_movements p ON p.movement_id = m.id WHERE m.guard_id = '${U(104)}' AND p.status_audit_id IS NOT NULL AND m.notes NOT LIKE '%backfilled%';
  IF v3 IS NULL OR v4 IS NULL THEN RAISE EXCEPTION 'edits: the live import filed no return for guard 3 / 4'; END IF;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', '{"sub":"${PERSON}","role":"authenticated"}', true);
  UPDATE public.guard_movement_reports SET notes = notes || ' [edited by an admin]' WHERE id = v3;
  UPDATE public.guard_movement_reports SET effective_date = effective_date - 2 WHERE id = v4;
  BEGIN
    UPDATE public.guard_movement_reports SET review_status = 'cancelled' WHERE id = v3;
  EXCEPTION WHEN insufficient_privilege THEN refused := true;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  IF NOT refused THEN RAISE EXCEPTION 'edits: the lifecycle guard did not refuse the cancel'; END IF;
END $edits$;
`
const world = payload + liveImport + edits

const preconditions = `
${assert(`(SELECT count(*) FROM public.roster_import_movements WHERE status_audit_id IS NOT NULL) = 5`, 'precondition: expected 3 live-filed + 2 backfilled linked returns')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports m JOIN public.roster_import_movements p ON p.movement_id = m.id WHERE p.status_audit_id IS NOT NULL AND m.notes LIKE '%backfilled%') = 2`, 'precondition: the backfill did not file 2 returns')}
${assert(`to_regprocedure('public.touch_roster_import_run(bigint)') IS NOT NULL AND to_regprocedure('public.guard_movement_import_return_guard()') IS NOT NULL`, 'precondition: A is not applied')}
${assert(`(SELECT notes FROM public.guard_movement_reports WHERE guard_id = '${U(103)}' AND movement_type = 'assignment_order') LIKE '%[edited by an admin]'`, 'precondition: the notes edit did not land')}
${assert(`EXISTS (SELECT 1 FROM (SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day <= ${TODAY} EXCEPT SELECT * FROM rbproof.ctl) x)`, 'precondition: the re-date changed no statistic, the numbers check would be vacuous')}
`

function mutate(sql, re, to, label) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${label}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
// slot values: the operator pastes the snapshot; the spec fills the same slot from the table the snapshot was taken into
const withSnapshot = (sql) => mutate(sql, /\$snapshot\$PASTE_VIEWDEF_SNAPSHOT_HERE\$snapshot\$::text/, '(SELECT def FROM rbproof.viewdef_snapshot)', 'fill the snapshot slot')
const withFallback = (sql) => mutate(sql, /false AS use_fallback/, 'true AS use_fallback', 'turn the fallback on')
const VERIFY = /DO \$verify_rollback\$[\s\S]*?\$verify_rollback\$;/
const noVerify = (sql) => mutate(sql, VERIFY, '', 'strip the postcondition')
const RB_OK = withSnapshot(RB)
const twice = (script) => `
${script}
CREATE TABLE rbproof.after1 AS SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily;
CREATE TABLE rbproof.objects1 AS SELECT * FROM rbproof.objects2();
${script}
`
const none = (selectSql, msg) => `DO $t$ DECLARE n int; r text; BEGIN
  SELECT count(*), string_agg(q.line, E'\\n  ' ORDER BY q.line) INTO n, r FROM (SELECT line FROM (${selectSql}) s(line) ORDER BY line LIMIT 8) q;
  IF n > 0 THEN RAISE EXCEPTION '${msg}:%', E'\\n  ' || r; END IF; END $t$;`
const diff = (a, b) => `SELECT x.kind || ' ' || x.ident || ' => ' || coalesce(x.def, '') FROM (SELECT kind, ident, def FROM ${a} EXCEPT SELECT kind, ident, def FROM ${b}) x`
const COLS = 'day, metric_key, dim, value, source'
const rowsOnlyIn = (a, b) => `SELECT r.day || ' ' || r.metric_key || ' [' || r.dim || '] ' || r.value || ' ' || r.source FROM ((${a}) EXCEPT (${b})) r`
const LIVE = `SELECT ${COLS} FROM public.deployment_stat_daily WHERE day <= ${TODAY}`
const CTL = `SELECT ${COLS} FROM rbproof.ctl`

const check = `
SELECT public.compute_deployment_stats(${TODAY});
${none(diff('rbproof.pre2', 'rbproof.objects2()'), 'a pre-PR object is missing or changed after the rollback')}
${none(diff('rbproof.objects2()', 'rbproof.pre2'), 'an object that did not exist before the PR is still there')}
${assert(`pg_get_viewdef('public.v_overdue_movements'::regclass) = (SELECT def FROM rbproof.viewdef_snapshot)`, 'v_overdue_movements is not the snapshot')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE submitted_by = '${SYS}' AND notes LIKE 'Auto-filed by roster reseed%' AND movement_type IN ('assignment_order', 'on_duty_borrowed')) = 0`, 'a system-filed return movement is left')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE id IN (SELECT movement_id FROM rbproof.captured)) = 0`, 'a captured return is left')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE submitted_by = '${SYS}' AND movement_type IN ('on_sick_leave', 'on_vacation_leave', 'suspended', 'awol_unverified')) >= 5`, 'the out-movements the import filed were deleted')}
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE metric_key LIKE 'movement%' AND day <= ${TODAY}) > 0`, 'no movement_in / movement_out numbers to compare')}
${none(rowsOnlyIn(LIVE, CTL), 'deployment_stat_daily has rows the pre-PR world does not give')}
${none(rowsOnlyIn(CTL, LIVE), 'deployment_stat_daily lacks rows the pre-PR world gives')}
${none(`SELECT r.day || ' ' || r.metric_key || ' ' || r.value FROM ((SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY} EXCEPT SELECT * FROM rbproof.after1) UNION ALL (SELECT * FROM rbproof.after1 EXCEPT SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY})) r`, 'the second run changed deployment_stat_daily')}
${none(diff('rbproof.objects2()', 'rbproof.objects1'), 'the second run changed the catalogue (added or altered)')}
${none(diff('rbproof.objects1', 'rbproof.objects2()'), 'the second run changed the catalogue (removed)')}
`
// the ids the runbook will delete, remembered before it runs (its own capture table is a temp table of its transaction)
const remember = `CREATE TABLE rbproof.captured AS SELECT movement_id FROM public.roster_import_movements WHERE status_audit_id IS NOT NULL;\n`
const run = (script) => preconditions + remember + twice(script)

// a reference to a filed return: the runbook must refuse, naming the table
const refuse = (what, sqlRef, expectError) => ({
  name: `control: ${what} references a filed return, so the runbook refuses and names it`,
  inject: world + `\n${sqlRef}\n` + RB_OK,
  expectError,
})
const aReturn = `(SELECT movement_id FROM public.roster_import_movements WHERE status_audit_id IS NOT NULL ORDER BY movement_id LIMIT 1)`

const RB_DRIFT = mutate(RB_OK, /-- Idempotent recompute: only this day's app rows are replaced\./, "-- Idempotent recompute: only this day's app rows are replaced (drifted).", 'drift the restored compute')
const RB_NO_DELETE_STMT = mutate(RB_OK, /  DELETE FROM public\.guard_movement_reports m WHERE m\.id IN \(SELECT movement_id FROM _rb_returns\);\n/, '', 'drop the DELETE statement')
const RB_NO_DELETE_BLOCK = mutate(RB_OK, /DO \$delete\$[\s\S]*?\$delete\$;/, '', 'drop the delete step')
const RB_NO_VIEW = mutate(RB_OK, /DO \$view\$[\s\S]*?\$view\$;/, '', 'skip the view restore')
const RB_KEEPS_GUARD = mutate(mutate(RB_OK, /DROP TRIGGER IF EXISTS trg_guard_movement_import_return_guard ON public\.guard_movement_reports;\n/, '', 'keep the trigger'),
  /DROP FUNCTION IF EXISTS public\.guard_movement_import_return_guard\(\);\n/, '', 'keep the trigger function')
const RB_NO_RECOMPUTE = mutate(RB_OK, /DO \$\$[\s\S]*?END \$\$;/, '', 'drop the recompute loop')

export default {
  fixture,
  template,
  payload,
  arms: [
    {
      name: 'after a live import and user edits the runbook runs twice cleanly, restores the pre-PR world exactly and reproduces the pre-PR numbers',
      inject: world + run(RB_OK),
      check,
      expect: 'pass',
    },
    {
      name: 'the documented FALLBACK (no snapshot, use_fallback = true) restores the same view definition',
      inject: world + run(withFallback(RB)),
      check,
      expect: 'pass',
    },
    {
      name: 'control: with no snapshot pasted and no fallback the runbook refuses and rolls back',
      inject: world + RB,
      expectError: 'no snapshot of v_overdue_movements was pasted',
    },
    refuse('a deployment_soundoffs row', `INSERT INTO public.deployment_soundoffs (movement_id) SELECT ${aReturn};`, 'deployment_soundoffs via deployment_soundoffs_movement_id_fkey'),
    refuse('a row of a table the runbook does not know', `INSERT INTO public.rb_unknown_child (movement_id) SELECT ${aReturn};`, 'rb_unknown_child via rb_unknown_child_movement_id_fkey'),
    refuse('a duplicate_of link from another movement', `UPDATE public.guard_movement_reports SET duplicate_of = ${aReturn} WHERE id = '${U(201)}';`, 'via guard_movement_reports_duplicate_of_fkey'),
    refuse('an awol case closing movement', `INSERT INTO public.awol_cases (employee_id, closing_movement_id) SELECT '${U(105)}', ${aReturn};`, 'awol_cases via awol_cases_closing_movement_id_fkey'),
    {
      name: 'control: without the DELETE statement its own count check stops the runbook',
      inject: world + run(RB_NO_DELETE_STMT),
      check,
      expectError: 'expected to delete',
    },
    {
      name: 'control: without the delete step and without a postcondition, the spec catches the system-filed returns left behind',
      inject: world + run(noVerify(RB_NO_DELETE_BLOCK)),
      check,
      expectError: 'a system-filed return movement is left',
    },
    {
      name: 'control: a restored compute that differs by one comment line is stopped by the runbook postcondition',
      inject: world + run(RB_DRIFT),
      check,
      expectError: 'compute_deployment_stats(date) prosrc md5',
    },
    {
      name: 'control: the same drift without a postcondition is caught by the catalogue comparison',
      inject: world + run(noVerify(RB_DRIFT)),
      check,
      expectError: 'a pre-PR object is missing or changed after the rollback',
    },
    {
      name: 'control: without the view restore and without a postcondition, the view comparison catches it',
      inject: world + run(noVerify(RB_NO_VIEW)),
      check,
      expectError: 'a pre-PR object is missing or changed after the rollback',
    },
    {
      name: 'control: without the guard trigger drop and without a postcondition, the leftover check catches it',
      inject: world + run(noVerify(RB_KEEPS_GUARD)),
      check,
      expectError: 'an object that did not exist before the PR is still there',
    },
    {
      name: 'control: without the recompute and without a postcondition, the numbers comparison catches it',
      inject: world + run(noVerify(RB_NO_RECOMPUTE)),
      check,
      expectError: 'deployment_stat_daily',
    },
  ],
}
