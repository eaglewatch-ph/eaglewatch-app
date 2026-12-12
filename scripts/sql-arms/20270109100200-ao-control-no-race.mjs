// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the AO control number allocator (#1751, migration 20270109100200_gm_file_movement_assign_ao_control_no.sql).
// The functional proof (numbers, deletes, seed, deny cases, grants) is supabase/tests/gm_file_movement.test.sql; this spec holds what one
// session cannot show: TWO admins filing an AO on the same day at the same time.
//
// WORLD. A minimal schema (employees, guard_movement_reports with the real unique index on ao_control_no, guard_movement_audit, an audit_log stub) and stubs
// for the functions gm_file_movement only CALLS on paths this arm does not exercise (closed-store conflict, licence posting). The migration
// under test is the REAL file: the counter table, the observe trigger, the allocator and the real gm_file_movement body.
//
// RACE. s1 files an AO for guard A as a signed-in admin and keeps its transaction open; s2 (started only once s1 holds the day's counter
// row, seen in pg_locks) files an AO for a DIFFERENT guard on the same day. s1 then waits until it OBSERVES s2 blocked on its transaction
// (pg_stat_activity wait_event_type = 'Lock', pg_blocking_pids) before it commits; nothing is timed by sleeping. Both commit with distinct
// numbers -1 / -2, both stored rows and both replies agree, and no 23505 is raised.
// CONTROL: the allocator replaced by the old rule (count of the day's AO-like rows + 1, no counter row): s2 computes the same number,
// waits on s1's uncommitted row in the unique index and fails 23505 when s1 commits.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270109100200_gm_file_movement_assign_ao_control_no.sql', 'utf8')
const old = /  INSERT INTO public\.ao_control_no_days AS d \(day, last_seq\)\n  VALUES \(p_day[\s\S]*?RETURNING d\.last_seq INTO v_seq;/
if ((MIG.match(new RegExp(old.source, 'g')) ?? []).length !== 1) throw new Error('control: the allocator INSERT was not found exactly once, the control would be vacuous')
const MIG_COUNT_ONLY = MIG.replace(old, () =>
  `  v_seq := (SELECT count(*) FROM public.guard_movement_reports r WHERE r.effective_date = p_day AND r.movement_type IN ('assignment_order', 'for_interview', 'for_ojt'))::int + 1;`)

const ADMIN = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const D1 = 'd9d9d9d9-0000-4000-8000-000000000001'
const D2 = 'd9d9d9d9-0000-4000-8000-000000000002'
const GA = 'e9e9e9e9-0000-4000-8000-000000000001'
const GB = 'e9e9e9e9-0000-4000-8000-000000000002'
const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const DAY = '2031-03-05'

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', '')::uuid $$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT auth.uid() IS NOT NULL $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT auth.uid() = '${ADMIN}'::uuid $$;
-- stubs for paths this arm never takes
CREATE FUNCTION public.gm_closed_store_conflict(p_status text, p_cur uuid, p_target text, p_new uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT NULL::jsonb $$;
CREATE FUNCTION public.licence_is_posting(p_status text, p_cur uuid, p_target text, p_new uuid, p_x boolean) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION public.licence_note_applied_op(p_movement uuid, p_x uuid, p_guard uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE TABLE public.employees (id uuid PRIMARY KEY, status text NOT NULL, detachment_id uuid);
CREATE TABLE public.guard_movement_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL, movement_type text NOT NULL, detachment_id uuid, effective_date date NOT NULL,
  borrowed_to_detachment_id uuid, notes text, submitted_by uuid, reviewer_id uuid, reviewed_at timestamptz, review_status text, applied_to_status boolean,
  prior_status text, prior_detachment_id uuid, duplicate_of uuid, reviewer_notes text, ao_control_no text, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX guard_movement_reports_ao_control_no_uidx ON public.guard_movement_reports (ao_control_no) WHERE ao_control_no IS NOT NULL;
CREATE TABLE public.guard_movement_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), movement_id uuid, op text, old_row jsonb, new_row jsonb);
-- audit_log: only the columns the migration's BEFORE INSERT trigger (audit_log_movement_create_control_no) and its WHEN clause read
CREATE TABLE public.audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action text NOT NULL, resource_type text, resource_id text, metadata jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.race_results (session text, reply jsonb);
GRANT USAGE ON SCHEMA auth, public TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
INSERT INTO public.employees VALUES ('${GA}', 'on_duty', '${D1}'), ('${GB}', 'on_duty', '${D1}');
`

const rpc = (guard) => `INSERT INTO public.race_results SELECT '${guard === GA ? 's1' : 's2'}', public.gm_file_movement(jsonb_build_object(
  'row', jsonb_build_object('guard_id', '${guard}'::uuid, 'movement_type', 'assignment_order', 'detachment_id', '${D2}'::uuid, 'effective_date', '${DAY}'::date),
  'expected_status', 'on_duty', 'assign_ao_control_no', true));`
const asAdmin = `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '${CLAIMS}', false);`

// s1: files and holds; commits only after it OBSERVES s2 blocked on its transaction (a Lock wait, blocked by s1's pid)
const s1 = `${asAdmin}
BEGIN;
${rpc(GA)}
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;
COMMIT;`
// s2: starts only once another backend holds a row lock on the day's counter table (s1 inside its filing)
const s2Gate = (rel) => `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = '${rel}'::regclass AND l.granted AND l.mode = 'RowExclusiveLock' AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never wrote ${rel}';
END $g$;`
const s2 = (rel) => `${s2Gate(rel)}
${asAdmin}
${rpc(GB)}`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const check = `
${assert(`(SELECT array_agg(ao_control_no ORDER BY ao_control_no) FROM public.guard_movement_reports) = ARRAY['31-03-05-1', '31-03-05-2']`, 'both filings must be stored with distinct numbers -1 and -2')}
${assert(`(SELECT reply->>'ao_control_no' FROM public.race_results WHERE session = 's1') = '31-03-05-1' AND (SELECT reply->>'ao_control_no' FROM public.race_results WHERE session = 's2') = '31-03-05-2'`, 'the replies must name the stored numbers (s1 -1, s2 -2)')}
${assert(`(SELECT g.ao_control_no FROM public.guard_movement_reports g WHERE g.id = (SELECT (reply->>'id')::uuid FROM public.race_results WHERE session = 's2')) = '31-03-05-2'`, 'the stored row of s2 must carry the number its reply names')}
${assert(`(SELECT last_seq FROM public.ao_control_no_days WHERE day = '${DAY}') = 2`, 'the day counter must read 2')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the migration loads in the minimal world; one filing is numbered -1 and the counter reads 1',
      check: `${asAdmin}
${rpc(GA)}
RESET ROLE;
${assert(`(SELECT reply->>'ao_control_no' FROM public.race_results WHERE session = 's1') = '31-03-05-1'`, 'smoke: the first AO of the day is -1')}
${assert(`(SELECT last_seq FROM public.ao_control_no_days WHERE day = '${DAY}') = 1`, 'smoke: the counter reads 1')}`,
      expect: 'pass' },
    { name: 'RACE: two admins file AOs for different guards on the same day; s2 is seen waiting on s1, then both commit with -1 and -2 and no 23505',
      race: { s1, s2: s2('public.ao_control_no_days') },
      check,
      expect: 'pass' },
    { name: 'RACE CONTROL: the old count rule (no counter row) gives s2 the same number; it waits on s1 and fails 23505 (proves the arm bites)',
      payload: MIG_COUNT_ONLY,
      // s1 holds its uncommitted report row; the old rule takes no counter row, so s2 is gated on the report table instead
      race: { s1, s2: s2('public.guard_movement_reports') },
      check,
      expectError: 'guard_movement_reports_ao_control_no_uidx',
      alsoExpect: ['both filings must be stored'] },
  ],
}
