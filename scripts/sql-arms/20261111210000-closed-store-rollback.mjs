// scripts/sql-arms/20261111210000-closed-store-rollback.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Rehearsal of the ROLLBACK of PR 3a (#1778, migration 20261111210000_gm_closed_store_conflict.sql), the one its header and the plan
// (docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md, A3 "Rollback") describe. It runs on the world of
// 20261108120000-gm-file-movement-race.mjs (imported, not retyped: the stats/AWOL/gm_commit_transition(20261012100000) world plus the fx
// helpers), where it first applies the two pre-3a migrations it will later restore (gm_file_movement 20261108120000, gm_commit_transition
// 20261108120200), builds the live view definition of 20260915190000 on top of the columns it reads, and records a BASELINE of every object
// 3a replaces: md5(pg_get_functiondef), proconfig, proacl and the comment of both functions, pg_get_viewdef, reloptions and relacl of the view.
//
//   1. PASS arm: apply the 3a migration, then the rollback statements exactly as the header gives them (the same line ranges of the same
//      files, asserted against the header text below), in the header's order: step 0 precondition, gm_file_movement, gm_commit_transition,
//      the two new functions and the view, the helper LAST. The check asserts that nothing 3a added is left, that every replaced object
//      equals its baseline (definition, settings, ACL, comment, reloptions), and then calls EVERY entry point of the old world against the
//      restored functions: gm_commit_transition apply (acknowledge) and revert (cancel), gm_file_movement (a status-only filing and a
//      duplicate park). Old code against the old SQL works again.
//   2. CONTROL, the precondition bites: a later function that still mentions the helper (the shape of a 3b function) makes step 0 raise.
//   2b. PASS arm, the allow-listed existence probe: a stand-in public.auto_close_ended_detachment(uuid, date) (the shape #1773 adds) whose body
//      only NAMES the helper, in to_regprocedure() and in a prosrc LIKE probe of the writers, (it never calls it; it answers hold writer_guard_missing when the helper is gone) does
//      not block step 0, survives the rollback, and is exempt in the final "no function still mentions the helper" check (#1860).
//   3. CONTROL, a skipped step is caught: leaving gm_commit_transition (or the view) on the 3a definition fails the baseline comparison.
//
// RLS is not modelled (the session is the table owner): the rollback is about definitions, settings and grants; role behaviour is the
// pgTAP files' (supabase/tests/gm_*.test.sql).
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'

const MIG = 'supabase/migrations/20261111210000_gm_closed_store_conflict.sql'
const F_FILE = 'supabase/migrations/20261108120000_gm_file_movement.sql'
const F_CT = 'supabase/migrations/20261108120200_gm_commit_transition_expected_status.sql'
const F_VIEW = 'supabase/migrations/20260915190000_employee_office_cohort_lens.sql'
const mig = fs.readFileSync(MIG, 'utf8')
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n')
const pick = (f, ranges) => ranges.map(([a, b]) => lines(f).slice(a - 1, b).join('\n')).join('\n')

// the line ranges the header gives (found the way the header's author found them), and a check that the header says the same
const fileL = lines(F_FILE)
const fileEnd = fileL.findIndex((l, i) => i > 56 && l === '$$;') + 1
const fileComment = fileL.findIndex((l) => l.startsWith('COMMENT ON FUNCTION')) + 1
const ctL = lines(F_CT)
const ctStart = ctL.findIndex((l) => l.startsWith('CREATE OR REPLACE FUNCTION public.gm_commit_transition')) + 1
const ctEnd = ctL.findIndex((l, i) => i > ctStart && l === '$$;') + 1
const ctAcl = ctL.findIndex((l) => l.startsWith('REVOKE ALL ON FUNCTION public.gm_commit_transition')) + 1
const viewL = lines(F_VIEW)
const viewStart = viewL.findIndex((l) => l.startsWith('CREATE OR REPLACE VIEW public.v_employees_with_effective_detachment')) + 1
const viewEnd = viewL.findIndex((l) => l.endsWith('x_out_sum xout ON xout.employee_id = e.id;')) + 1
const viewGrant = viewL.findIndex((l) => l.startsWith('GRANT SELECT ON public.v_employees_with_effective_detachment')) + 1
const HEADER_SEDS = [
  `sed -n '${fileL.findIndex((l) => l.startsWith('CREATE OR REPLACE FUNCTION public.gm_file_movement')) + 1},${fileEnd}p;${fileComment},${fileL.length - 1}p' supabase/migrations/20261108120000_gm_file_movement.sql`,
  `sed -n '${ctStart},${ctEnd}p;${ctAcl},${ctAcl + 1}p' supabase/migrations/20261108120200_gm_commit_transition_expected_status.sql`,
  `sed -n '${viewStart},${viewEnd}p;${viewGrant}p' supabase/migrations/20260915190000_employee_office_cohort_lens.sql`,
]
for (const s of HEADER_SEDS) {
  if (!mig.includes(s)) throw new Error(`the migration header's rollback line ranges drifted from the source files; expected the header to contain: ${s}`)
}

const R_FILE = pick(F_FILE, [[fileL.findIndex((l) => l.startsWith('CREATE OR REPLACE FUNCTION public.gm_file_movement')) + 1, fileEnd], [fileComment, fileL.length - 1]])
const R_CT = pick(F_CT, [[ctStart, ctEnd], [ctAcl, ctAcl + 1]])
const R_VIEW = pick(F_VIEW, [[viewStart, viewEnd], [viewGrant, viewGrant]])
const OLD_VIEW = pick(F_VIEW, [[viewStart, viewEnd]])

const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'

// the view reads these columns: give employees / episodes the ones the race world lacks (types only matter for the dates)
const empCols = [...new Set([...OLD_VIEW.matchAll(/\be\.("?\w+"?)/g)].map((m) => m[1].replace(/"/g, '')))]
const epCols = { employee_id: 'uuid', start_date: 'date', end_date: 'date', exit_reason: 'text', detachment_id: 'uuid', created_at: 'timestamptz' }
const DATE_COLS = new Set(['start_date', 'end_date'])
const worldSetup = `
CREATE TABLE IF NOT EXISTS public.employee_prior_employment (employee_id uuid, start_date date, end_date date);
${empCols.map((c) => `ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS "${c}" ${DATE_COLS.has(c) ? 'date' : c === 'detachment_id' ? 'uuid' : 'text'};`).join('\n')}
${Object.entries(epCols).map(([c, t]) => `ALTER TABLE public.employee_employment_episodes ADD COLUMN IF NOT EXISTS ${c} ${t};`).join('\n')}
-- the two pre-3a migrations 3a restates, then the live view
${fs.readFileSync(F_FILE, 'utf8')}
${fs.readFileSync(F_CT, 'utf8')}
${OLD_VIEW}
GRANT SELECT ON public.v_employees_with_effective_detachment TO authenticated;
-- the BASELINE every replaced object must return to
CREATE TABLE public.rb_baseline AS
SELECT p.proname::text AS k, md5(pg_get_functiondef(p.oid)) AS def, p.proconfig::text AS cfg, p.proacl::text AS acl, obj_description(p.oid, 'pg_proc') AS cmt
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('gm_commit_transition', 'gm_file_movement')
UNION ALL
SELECT 'view', md5(pg_get_viewdef(c.oid)), c.reloptions::text, c.relacl::text, NULL
  FROM pg_class c WHERE c.oid = 'public.v_employees_with_effective_detachment'::regclass;
`

// auto_close_ended_detachment (#1773) is allow-listed in step 0 and in goneCheck: its source only NAMES the helper (in to_regprocedure() and a prosrc LIKE probe) to test that it exists
// (existence probe, fail-safe hold writer_guard_missing once the helper is gone); it never calls it.
const PRECONDITION = `
DO $rb$ DECLARE v_left text; BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_left FROM pg_proc p
   WHERE p.prosrc ILIKE '%gm_closed_store_conflict%'
     AND p.proname NOT IN ('gm_closed_store_conflict', 'gm_commit_transition', 'gm_file_movement', 'gm_return_borrowed', 'gm_restore_guard_after_request_revert', 'gm_revert_request_restoring_guard', 'auto_close_ended_detachment');
  IF v_left IS NOT NULL THEN RAISE EXCEPTION 'rollback precondition: still referenced by %', v_left; END IF;
END $rb$;`

const rollback = ({ skipCt = false, skipView = false } = {}) => `${PRECONDITION}
${R_FILE}
${skipCt ? '' : R_CT}
DROP FUNCTION public.gm_return_borrowed(uuid, boolean);
DROP FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean);
DROP FUNCTION public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean);
${skipView ? '' : R_VIEW}
DROP FUNCTION public.gm_closed_store_conflict(text, uuid, text, uuid, boolean);`

const CLAIMS = `SELECT set_config('request.jwt.claims', '{"sub":"${ADMIN}","role":"authenticated"}', false);`
const FILE_CALL = (n, type) => `public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', fx.g(${n}), 'movement_type', '${type}',
    'detachment_id', '${D1}'::uuid, 'effective_date', (now() AT TIME ZONE 'Asia/Manila')::date, 'notes', 'rollback rehearsal'), 'expected_status', 'on_duty'))`

const baselineCheck = `
DO $t$ DECLARE r record; BEGIN
  FOR r IN SELECT * FROM public.rb_baseline LOOP
    IF r.k = 'view' THEN
      IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.v_employees_with_effective_detachment'::regclass
                      AND md5(pg_get_viewdef(c.oid)) = r.def AND c.reloptions::text IS NOT DISTINCT FROM r.cfg AND c.relacl::text IS NOT DISTINCT FROM r.acl) THEN
        RAISE EXCEPTION 'rollback: the view differs from the pre-3a baseline';
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.k AND md5(pg_get_functiondef(p.oid)) = r.def
                       AND p.proconfig::text IS NOT DISTINCT FROM r.cfg AND p.proacl::text IS NOT DISTINCT FROM r.acl
                       AND obj_description(p.oid, 'pg_proc') IS NOT DISTINCT FROM r.cmt) THEN
      RAISE EXCEPTION 'rollback: % differs from the pre-3a baseline (definition, settings, ACL or comment)', r.k;
    END IF;
  END LOOP;
END $t$;`

const goneCheck = `
DO $t$ BEGIN
  IF to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)') IS NOT NULL
     OR to_regprocedure('public.gm_return_borrowed(uuid, boolean)') IS NOT NULL
     OR to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)') IS NOT NULL
     OR to_regprocedure('public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean)') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback: an object 3a added is still there';
  END IF;
  -- auto_close_ended_detachment only probes the helper with to_regprocedure (fail-safe hold writer_guard_missing): exempt (#1860)
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.prosrc ILIKE '%gm_closed_store_conflict%' AND p.proname <> 'auto_close_ended_detachment') THEN
    RAISE EXCEPTION 'rollback: a function still mentions the helper';
  END IF;
END $t$;`

// every entry point of the old world, against the restored functions
const entryPoints = `
${CLAIMS}
SELECT fx.mk(60, 'on_duty');
SELECT fx.mv(60, 1, 'on_sick_leave', 'on_duty', now() - interval '1 hour');
SELECT fx.mk(61, 'on_duty');
SELECT fx.mv(61, 1, 'on_sick_leave', 'on_duty', now() - interval '1 hour');
DO $t$ DECLARE v jsonb; BEGIN
  -- gm_file_movement: a status-only filing commits, the same filing again only parks as a duplicate
  v := ${FILE_CALL(60, 'for_interview')};
  IF v->>'status' IS DISTINCT FROM 'committed' OR (v->>'applied')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'entry point gm_file_movement (status-only): %', v; END IF;
  v := public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', fx.g(60), 'movement_type', 'for_interview',
    'detachment_id', '${D1}'::uuid, 'effective_date', (now() AT TIME ZONE 'Asia/Manila')::date, 'notes', 'rollback rehearsal'), 'expected_status', 'for_interview'));
  IF v->>'status' IS DISTINCT FROM 'committed' OR (v->>'applied')::boolean IS NOT FALSE OR v->>'duplicate_of' IS NULL THEN
    RAISE EXCEPTION 'entry point gm_file_movement (duplicate park): %', v;
  END IF;
  -- gm_commit_transition: a revert (cancel of an acknowledged movement restores the prior status) ...
  v := public.gm_commit_transition(jsonb_build_object('id', fx.m(61, 1), 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', fx.g(61), 'status', 'on_duty'),
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', '${ADMIN}', 'actor_role', 'admin', 'reason', null)));
  IF v->>'status' IS DISTINCT FROM 'committed' THEN RAISE EXCEPTION 'entry point gm_commit_transition (revert): %', v; END IF;
  -- ... and an apply (a pending movement acknowledged with the expected-guard keys 20261108120200 added)
  INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, notes)
  VALUES (fx.m(61, 2), fx.g(61), '${D1}', 'on_sick_leave', (now() AT TIME ZONE 'Asia/Manila')::date, 'pending', '${ADMIN}', 'rollback rehearsal');
  v := public.gm_commit_transition(jsonb_build_object('id', fx.m(61, 2), 'from', 'pending',
    'update', jsonb_build_object('review_status', 'acknowledged', 'applied_to_status', true, 'prior_status', 'on_duty'),
    'employee', jsonb_build_object('id', fx.g(61), 'status', 'on_sick_leave', 'expected_status', 'on_duty'),
    'audit', jsonb_build_object('from_status', 'pending', 'to_status', 'acknowledged', 'actor_id', '${ADMIN}', 'actor_role', 'admin', 'reason', null)));
  IF v->>'status' IS DISTINCT FROM 'committed' THEN RAISE EXCEPTION 'entry point gm_commit_transition (apply): %', v; END IF;
  IF (SELECT status FROM public.employees WHERE id = fx.g(61)) IS DISTINCT FROM 'on_sick_leave' THEN RAISE EXCEPTION 'entry point gm_commit_transition (apply): the guard was not flipped'; END IF;
END $t$;`

export default {
  fixture: race.fixture,
  template: race.template,
  payload: mig,
  arms: [
    {
      name: 'rollback: the 3a migration then its header rollback restores every replaced object to the pre-3a baseline, removes what 3a added, and every old entry point works',
      setup: worldSetup,
      inject: rollback(),
      check: `${goneCheck}\n${baselineCheck}\n${entryPoints}`,
      expect: 'pass',
    },
    {
      name: 'rollback: a stand-in auto_close_ended_detachment that only probes the helper with to_regprocedure does not block the rollback and goneCheck passes (#1860)',
      setup: `${worldSetup}
CREATE FUNCTION public.auto_close_ended_detachment(p_id uuid, p_expected_last_end date) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN
  RETURN to_regprocedure('public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NOT NULL; END $f$;`,
      inject: rollback(),
      check: `${goneCheck}
${baselineCheck}
DO $t$ BEGIN
  IF to_regprocedure('public.auto_close_ended_detachment(uuid,date)') IS NULL THEN RAISE EXCEPTION 'the stand-in probe function was dropped'; END IF;
  IF public.auto_close_ended_detachment(NULL, NULL) IS NOT FALSE THEN RAISE EXCEPTION 'the probe should now see the helper gone'; END IF;
END $t$;`,
      expect: 'pass',
    },
    {
      name: 'CONTROL: step 0 bites when a later function (the shape of a 3b function) still references the helper',
      setup: `${worldSetup}
CREATE FUNCTION public.rb_later_caller() RETURNS jsonb LANGUAGE plpgsql AS $f$ BEGIN RETURN public.gm_closed_store_conflict('on_duty', NULL, 'on_duty', NULL); END $f$;`,
      inject: rollback(),
      check: goneCheck,
      expectError: 'rollback precondition: still referenced by',
    },
    {
      name: 'CONTROL: leaving gm_commit_transition on the 3a definition fails the baseline comparison',
      setup: worldSetup,
      inject: rollback({ skipCt: true }),
      check: baselineCheck,
      expectError: 'rollback: gm_commit_transition differs from the pre-3a baseline',
    },
    {
      name: 'CONTROL: leaving the view on the gated 3a definition fails the baseline comparison',
      setup: worldSetup,
      inject: rollback({ skipView: true }),
      check: baselineCheck,
      expectError: 'rollback: the view differs from the pre-3a baseline',
    },
  ],
}
