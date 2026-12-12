// Auto-close of ended stores (20261110140000). The TWO-SESSION arms; the single-session behaviour is proven by
// supabase/tests/detachment_auto_close.test.sql. Proves:
//   (1) smoke: from the real termination-guard migration + the current set_detachment_status, the payload (incl. its own
//       postcondition) applies and an eligible store closes as service_role;
//   (2) two concurrent auto-close calls on one store -> exactly one 'closed', the other held not_candidate, one closures row;
//   (3) lock order (R3-2), with a gapless client present: auto-close vs a renumber-shaped writer (advisory lock, THEN the row) -> no
//       deadlock, both land; auto-close vs set_detachment_status -> serialized, one wins, the other sees the result; and the BITE:
//       the function with its advisory-lock line removed deadlocks against the renumber-shaped writer (40P01), so (3) is not vacuous
//       (the renumber-shaped writer also stands in for the prod-only trigger store_groups_lock_first);
//   (4) hold 8 (R3-1): the RPC holds the covering payroll period FOR SHARE, so a concurrent reopen UPDATE is seen BLOCKED until the
//       RPC's transaction commits; the BITE: without FOR SHARE the reopen is not blocked;
//   (5) IDOF extension (R1-B1): s1 holds the payroll-period row FOR UPDATE, s2 calls the RPC (reads the expired IDOF, then blocks on
//       the period), s1 extends the IDOF end_date and commits -> s2 answers held not_candidate, the store stays operational. The BITE:
//       with the final IDOF re-judgement removed s2 closes the store over the extension. And the RPC's IDOF rows are read FOR SHARE as
//       the last step, so an extension arriving after the re-judgement is BLOCKED until the RPC commits; the BITE: without FOR SHARE
//       the extension is not blocked.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const ADMIN = 1
const ALPHA = 11, BRAVO = 12
const CLIENT = 900
const BATCH = 700
const T = `public.detachment_today_pht()`

const GUARD_MIGRATION = readFileSync('supabase/migrations/20261007140000_detachment_termination_guard.sql', 'utf8')
const SUB_MIGRATION = readFileSync('supabase/migrations/20261012120000_sub_detachments_schema.sql', 'utf8')
const PAYLOAD = readFileSync('supabase/migrations/20261110140000_detachment_auto_close.sql', 'utf8')

// The CURRENT set_detachment_status (sub-detachments version, the latest definition in the migrations).
const SET_STATUS_FN = (() => {
  const head = 'CREATE OR REPLACE FUNCTION public.set_detachment_status('
  const start = SUB_MIGRATION.indexOf(head)
  if (start < 0) throw new Error('set_detachment_status not found in the sub-detachments migration')
  const tail = 'END $$;'
  const end = SUB_MIGRATION.indexOf(tail, start)
  if (end < 0) throw new Error('end of set_detachment_status not found')
  return SUB_MIGRATION.slice(start, end + tail.length)
})()

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon, service_role;
-- Supabase's service_role bypasses RLS.
ALTER ROLE service_role BYPASSRLS;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', active boolean NOT NULL DEFAULT true);
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT public.is_admin() $$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT coalesce((SELECT active FROM public.profiles WHERE id = auth.uid()), false) $$;
GRANT EXECUTE ON FUNCTION public.is_admin(), public.is_admin_tier(), public.is_active_user() TO authenticated;
CREATE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
GRANT EXECUTE ON FUNCTION public.is_permanent_out_status(text) TO authenticated, service_role;
-- A GAPLESS client: set_detachment_status and the auto-close then take the store-group advisory lock, as on prod.
CREATE TABLE public.clients (id uuid PRIMARY KEY, gapless_store_groups boolean NOT NULL DEFAULT false);
GRANT SELECT ON public.clients TO authenticated, service_role;
CREATE TABLE public.detachments (
  id uuid PRIMARY KEY, name text NOT NULL, client_id uuid,
  status text NOT NULL DEFAULT 'operational' CONSTRAINT detachments_status_check CHECK (status IN ('operational','single_post','terminated')),
  start_date date, end_date date, duty_ds_start time,
  batch_id uuid, is_main_office boolean NOT NULL DEFAULT false, parent_detachment_id uuid);
ALTER TABLE public.detachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY d_read ON public.detachments FOR SELECT TO authenticated USING (public.is_active_user());
CREATE POLICY d_admin_upd ON public.detachments FOR UPDATE TO authenticated
  USING (public.is_active_user() AND public.is_admin()) WITH CHECK (public.is_active_user() AND public.is_admin());
GRANT SELECT, INSERT, UPDATE ON public.detachments TO authenticated;
-- The tables the function reads.
CREATE TABLE public.idof_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL, start_date date, end_date date);
-- detachment_id carries prod's FK (010_unified_employees.sql:51): a move or insert ONTO a store takes FOR KEY SHARE on the store row, which conflicts with the
-- cron's FOR UPDATE; without it the arms would model a schema prod does not have (R7-B1 review).
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL, status text NOT NULL DEFAULT 'on_duty');
CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), batch_id uuid NOT NULL, start_date date NOT NULL, end_date date NOT NULL, status text NOT NULL DEFAULT 'open');
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_type text NOT NULL, status text NOT NULL, subject_guard_id uuid,
  admin_assigned_detachment_id uuid, materialized_movement_id uuid);
CREATE TABLE public.guard_movement_reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), movement_type text NOT NULL, review_status text NOT NULL,
  applied_to_status boolean NOT NULL DEFAULT false, detachment_id uuid, borrowed_to_detachment_id uuid,
  prior_detachment_id uuid, returned_at timestamptz, guard_id uuid, prior_status text);
-- Provenance of the roster / stats import's filed returns (hold 4b reads it; no row here, so nothing is excluded).
CREATE TABLE public.roster_import_movements (movement_id uuid PRIMARY KEY, status_audit_id bigint UNIQUE);
-- The tables the payload writes to / seeds.
CREATE TABLE public.admin_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text NOT NULL, payload jsonb);
CREATE TABLE public.notification_registry (
  source text NOT NULL, key text NOT NULL, label text NOT NULL, description text NOT NULL DEFAULT '', topic text NOT NULL, severity text NOT NULL,
  action_required boolean NOT NULL DEFAULT false, enabled boolean NOT NULL DEFAULT true, channels text[] NOT NULL DEFAULT '{in_app}',
  mandatory boolean NOT NULL DEFAULT true, audience jsonb NOT NULL DEFAULT '[]', route_via_registry boolean NOT NULL DEFAULT false, added_on date,
  PRIMARY KEY (source, key));
INSERT INTO public.profiles VALUES ('${id(ADMIN)}', ARRAY['admin'], true);
INSERT INTO public.clients VALUES ('${id(CLIENT)}', true);

-- The REAL termination-guard migration (history table, guard trigger, closures) and the CURRENT set_detachment_status on top of it.
${GUARD_MIGRATION}
${SET_STATUS_FN}

-- Stand-in for prod's store_groups_lock_first: a renumber-shaped writer takes the store-group advisory lock BEFORE its row.
CREATE FUNCTION public.sg_lock_first() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.clients WHERE gapless_store_groups) THEN PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber')); END IF;
  RETURN NULL; END $$;
CREATE TRIGGER store_groups_lock_upd BEFORE UPDATE OF name, status ON public.detachments FOR EACH STATEMENT EXECUTE FUNCTION public.sg_lock_first();

-- Two eligible stores: active, started 2025-01-01, one IDOF line that ended 10 days ago, in a batch whose covering period is CLOSED, history old.
INSERT INTO public.payroll_periods (id, batch_id, start_date, end_date, status) VALUES ('${id(950)}', '${id(BATCH)}', ${T} - 60, ${T} + 60, 'closed');
INSERT INTO public.detachments (id, name, client_id, status, start_date, batch_id) VALUES
  ('${id(ALPHA)}', 'Alpha', '${id(CLIENT)}', 'operational', '2025-01-01', '${id(BATCH)}'),
  ('${id(BRAVO)}', 'Bravo', '${id(CLIENT)}', 'operational', '2025-01-01', '${id(BATCH)}');
INSERT INTO public.idof_entries (detachment_id, start_date, end_date) VALUES
  ('${id(ALPHA)}', ${T} - 100, ${T} - 10), ('${id(BRAVO)}', ${T} - 100, ${T} - 10);
UPDATE public.detachment_status_history SET changed_at = now() - interval '300 days';
CREATE TABLE public.race_results (session text PRIMARY KEY, outcome text);
GRANT ALL ON public.race_results TO authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`

const q = (s) => `'${s.replace(/'/g, "''")}'`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT coalesce((${cond}), false) THEN RAISE EXCEPTION ${q(msg)}; END IF; END $t$;`
const asAdmin = `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(ADMIN)}","role":"authenticated"}', false);`
const asService = `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
const st = (n) => `(SELECT status FROM public.detachments WHERE id = '${id(n)}')`
const closuresOf = (n) => `(SELECT count(*) FROM public.detachment_auto_closures WHERE detachment_id = '${id(n)}')`
const result = (who) => `(SELECT outcome FROM public.race_results WHERE session = '${who}')`

// ── Mutation controls from the migration's own text, by split/join; every needle must match exactly once. ──
const mutateOnce = (text, needle, replacement, what) => {
  const parts = text.split(needle)
  if (parts.length !== 2) throw new Error(`bite setup: ${what} needle matched ${parts.length - 1} times (expected exactly 1)`)
  return parts.join(replacement)
}
const AUTO_CLOSE_FN = (() => {
  const head = 'CREATE OR REPLACE FUNCTION public.auto_close_ended_detachment('
  const start = PAYLOAD.indexOf(head)
  if (start < 0) throw new Error('auto_close_ended_detachment not found in the migration')
  const tail = 'END $$;'
  const end = PAYLOAD.indexOf(tail, start)
  if (end < 0) throw new Error('end of auto_close_ended_detachment not found')
  return PAYLOAD.slice(start, end + tail.length)
})()
const NO_ADVISORY_LOCK = mutateOnce(AUTO_CLOSE_FN, `    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));\n`, '    NULL;\n', 'advisory-lock line')
const NO_FOR_SHARE = mutateOnce(AUTO_CLOSE_FN, `ORDER BY pp.id FOR SHARE) s;`, `ORDER BY pp.id) s;`, 'FOR SHARE')
const NO_IDOF_FOR_SHARE = mutateOnce(AUTO_CLOSE_FN, `ORDER BY i.id FOR SHARE) r;`, `ORDER BY i.id) r;`, 'IDOF FOR SHARE')
// The final IDOF re-judgement removed (both of its holds neutralised): the early, unlocked read is all that is left.
const NO_IDOF_RECHECK = mutateOnce(
  mutateOnce(AUTO_CLOSE_FN, `IF v_rows2 = 0 OR v_open2 > 0 THEN`, `IF false THEN`, 'IDOF open recheck'),
  `IF v_last2 IS DISTINCT FROM v_last THEN`, `IF false THEN`, 'IDOF stale recheck')

// ── race plumbing (modelled on 20261007140000-detachment-termination-guard.mjs) ──
const upsertResult = (who, expr) => `INSERT INTO public.race_results VALUES ('${who}', ${expr}) ON CONFLICT (session) DO UPDATE SET outcome = EXCLUDED.outcome`
// s1 holds its transaction (and the advisory lock) until s2 is seen BLOCKED on it; only then does it go on.
const WAIT_FOR_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// Like WAIT_FOR_S2 but RECORDS whether s2 was ever seen blocked (for the FOR SHARE bite, where "not blocked" is the expected outcome).
const OBSERVE_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; seen boolean := false; BEGIN
  FOR i IN 1..30 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN seen := true; EXIT; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  ${upsertResult('s1_obs', `CASE WHEN seen THEN 'blocked' ELSE 'not_blocked' END`)};
END $w$;`
// s2 first waits (as superuser) until s1 actually HOLDS an advisory lock, so a slow s1 connect can't let s2 win.
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
END $g$;`
const autoClose = (who, n, last = `${T} - 10`) => `DO $x$ DECLARE v record; BEGIN
  SELECT * INTO v FROM public.auto_close_ended_detachment('${id(n)}', ${last});
  ${upsertResult(who, `v.outcome || ':' || coalesce(v.hold_key, '')`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult(who, 'SQLSTATE')}; END $x$;`

// (2) two concurrent auto-closes of one store.
const TWO_CLOSERS = {
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\n${WAIT_FOR_S2}\nCOMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (3a) renumber-shaped writer (advisory lock, THEN the row) vs auto-close on the same store.
const RENUMBER_RACE = {
  s1: `BEGIN;
DO $r$ BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  ${upsertResult('s1', `'locked'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
${WAIT_FOR_S2}
DO $r$ BEGIN
  UPDATE public.detachments SET name = 'renumbered' WHERE id = '${id(ALPHA)}';
  ${upsertResult('s1', `'ok'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $r$;
COMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (3b) a manual set_detachment_status (advisory lock, then row) vs auto-close on the same store.
const MANUAL_VS_AUTO = {
  s1: `BEGIN;
${asAdmin}
DO $x$ BEGIN
  PERFORM * FROM public.set_detachment_status(ARRAY['${id(ALPHA)}'::uuid], 'terminated', ${T} - 10);
  ${upsertResult('s1', `'ok'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s1', 'SQLSTATE')}; END $x$;
${WAIT_FOR_S2}
COMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (4) the RPC (holding the covering period FOR SHARE) vs a period reopen.
const REOPEN_RACE = {
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\n${OBSERVE_S2}\nCOMMIT;`,
  s2: `${S2_GATE}
DO $x$ BEGIN
  UPDATE public.payroll_periods SET status = 'open' WHERE id = '${id(950)}';
  ${upsertResult('s2', `'reopened'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s2', 'SQLSTATE')}; END $x$;`,
}

// (5a) IDOF extension during the RPC's lock wait: s1 holds the covering period FOR UPDATE; s2 (the RPC) blocks on it after reading the
// expired IDOF; s1 extends the IDOF line into the future and commits. The advisory lock s1 takes (after the period lock) only gates s2.
const IDOF_EXTENSION_RACE = {
  s1: `BEGIN;
SELECT 1 FROM public.payroll_periods WHERE id = '${id(950)}' FOR UPDATE;
SELECT pg_advisory_xact_lock(4242);
${WAIT_FOR_S2}
UPDATE public.idof_entries SET end_date = ${T} + 30 WHERE detachment_id = '${id(ALPHA)}';
COMMIT;`,
  s2: `${S2_GATE}\n${asService}\n${autoClose('s2', ALPHA)}`,
}
// (5b) the RPC (holding the IDOF rows FOR SHARE after its last wait) vs an IDOF extension arriving later.
const IDOF_LATE_EXTENSION_RACE = {
  s1: `BEGIN;\n${asService}\n${autoClose('s1', ALPHA)}\n${OBSERVE_S2}\nCOMMIT;`,
  s2: `${S2_GATE}
DO $x$ BEGIN
  UPDATE public.idof_entries SET end_date = ${T} + 30 WHERE detachment_id = '${id(ALPHA)}';
  ${upsertResult('s2', `'extended'`)};
EXCEPTION WHEN OTHERS THEN ${upsertResult('s2', 'SQLSTATE')}; END $x$;`,
}

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'smoke: the payload applies on the real guard migration + set_detachment_status, and an eligible store closes as service_role',
      check: asService +
        assert(`(SELECT count(*) FROM public.auto_close_ended_detachment('${id(ALPHA)}', ${T} - 10) WHERE outcome = 'closed' AND hold_key IS NULL AND batch_id IS NOT NULL) = 1`, 'smoke: not closed') +
        assert(`${st(ALPHA)} = 'terminated' AND ${closuresOf(ALPHA)} = 1`, 'smoke: store not terminated / closures row missing') +
        assert(`${st(BRAVO)} = 'operational'`, 'smoke: the other store was touched'),
      expect: 'pass' },
    { name: 'race: two concurrent auto-closes of one store -> exactly one closed, the other held not_candidate, one closures row',
      race: TWO_CLOSERS,
      check: assert(`${result('s1')} = 'closed:' AND ${result('s2')} = 'held:not_candidate'`, 'race: the loser must be held not_candidate (a SQLSTATE here is an error)') +
        assert(`${closuresOf(ALPHA)} = 1`, 'race: exactly one closures row') +
        assert(`(SELECT count(*) FROM public.detachment_status_history WHERE detachment_id = '${id(ALPHA)}' AND new_status = 'terminated') = 1`, 'race: exactly one terminate history row') +
        assert(`${st(ALPHA)} = 'terminated'`, 'race: store not terminated'),
      expect: 'pass' },
    { name: 'lock order: renumber-shaped writer (advisory lock, then row) vs auto-close — no deadlock, both land',
      race: RENUMBER_RACE,
      check: assert(`${result('s1')} = 'ok' AND ${result('s2')} = 'closed:'`, 'lock order: both sessions must finish (a deadlock victim records 40P01)') +
        assert(`${st(ALPHA)} = 'terminated' AND (SELECT name FROM public.detachments WHERE id = '${id(ALPHA)}') = 'renumbered' AND ${closuresOf(ALPHA)} = 1`, 'lock order: both writes must land'),
      expect: 'pass' },
    { name: "bite: the same race with the function's advisory lock removed deadlocks",
      inject: NO_ADVISORY_LOCK,
      race: RENUMBER_RACE,
      check: assert(`(SELECT count(*) FROM public.race_results WHERE outcome = '40P01') >= 1`, 'bite: no deadlock recorded — the lock-order race proves nothing'),
      expect: 'pass' },
    { name: 'lock order: a manual set_detachment_status vs auto-close on the same store — serialized, one wins, the other sees the result',
      race: MANUAL_VS_AUTO,
      check: assert(`${result('s1')} = 'ok' AND ${result('s2')} = 'held:not_candidate'`, 'manual vs auto: the manual change wins, the job is held not_candidate') +
        assert(`${closuresOf(ALPHA)} = 0 AND ${st(ALPHA)} = 'terminated'`, 'manual vs auto: the job wrote no closures row') +
        assert(`(SELECT count(*) FROM public.detachment_status_history WHERE detachment_id = '${id(ALPHA)}' AND new_status = 'terminated') = 1`, 'manual vs auto: exactly one terminate history row'),
      expect: 'pass' },
    { name: 'hold 8: a period reopen is BLOCKED by the RPC\'s FOR SHARE until the RPC commits (then lands)',
      race: REOPEN_RACE,
      check: assert(`${result('s1')} = 'closed:'`, 'reopen race: the RPC must close the store') +
        assert(`${result('s1_obs')} = 'blocked'`, 'reopen race: the reopen was never seen blocked on the RPC') +
        assert(`${result('s2')} = 'reopened' AND (SELECT status FROM public.payroll_periods WHERE id = '${id(950)}') = 'open'`, 'reopen race: the reopen must land after the commit'),
      expect: 'pass' },
    { name: 'bite: without FOR SHARE the reopen is not blocked',
      inject: NO_FOR_SHARE,
      race: REOPEN_RACE,
      check: assert(`${result('s1_obs')} = 'not_blocked'`, 'bite: the reopen was blocked even without FOR SHARE — the blocked arm proves nothing'),
      expect: 'pass' },
    { name: 'IDOF extension: an extension committed during the RPC\'s payroll-period lock wait is seen -> held not_candidate, the store stays operational',
      race: IDOF_EXTENSION_RACE,
      check: assert(`${result('s2')} = 'held:not_candidate'`, 'IDOF extension: the RPC must answer held not_candidate (closed = it closed over the extension)') +
        assert(`${st(ALPHA)} = 'operational' AND ${closuresOf(ALPHA)} = 0`, 'IDOF extension: the store must stay operational with no closures row') +
        assert(`(SELECT end_date FROM public.idof_entries WHERE detachment_id = '${id(ALPHA)}') = ${T} + 30`, 'IDOF extension: the extension must have landed'),
      expect: 'pass' },
    { name: 'bite: with the final IDOF re-judgement removed the same interleaving closes the store over the extension',
      inject: NO_IDOF_RECHECK,
      race: IDOF_EXTENSION_RACE,
      check: assert(`${result('s2')} = 'closed:' AND ${st(ALPHA)} = 'terminated'`, 'bite: the RPC did not close over the extension — the IDOF extension arm proves nothing'),
      expect: 'pass' },
    { name: 'IDOF rows are read FOR SHARE as the last step: a later extension is BLOCKED until the RPC commits (then lands on the closed store)',
      race: IDOF_LATE_EXTENSION_RACE,
      check: assert(`${result('s1')} = 'closed:'`, 'late IDOF extension: the RPC must close the store') +
        assert(`${result('s1_obs')} = 'blocked'`, 'late IDOF extension: the extension was never seen blocked on the RPC') +
        assert(`${result('s2')} = 'extended'`, 'late IDOF extension: the extension must land after the commit'),
      expect: 'pass' },
    { name: 'bite: without the IDOF FOR SHARE the late extension is not blocked',
      inject: NO_IDOF_FOR_SHARE,
      race: IDOF_LATE_EXTENSION_RACE,
      check: assert(`${result('s1_obs')} = 'not_blocked'`, 'bite: the extension was blocked even without FOR SHARE — the blocked arm proves nothing'),
      expect: 'pass' },
  ],
}
