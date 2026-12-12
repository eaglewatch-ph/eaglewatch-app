// scripts/sql-arms/20261104150000-sa-payroll-day-reviews.mjs
// Arms for 20261104150000_sa_payroll_day_reviews.sql (SA payroll day reviews, PR 1).
// World = a hand-built stub (profiles + is_admin_tier + a bare sa_payroll_dmcs + Supabase-style DEFAULT PRIVILEGES for public tables), then the
// migration slice is the payload. The default privileges are the point: without the migration's own REVOKE the session roles would hold ALL.
// Proves: (1) shape: columns, unique key, index, RLS on, exactly one SELECT policy; (2) anon holds nothing and is refused every verb;
// (3) PRIVILEGES (has_table_privilege, never an RLS-denied insert - RLS raises 42501 too, so a denied insert cannot tell a missing REVOKE
// from a missing policy; Codex plan review P2): authenticated holds SELECT only, service_role the four verbs; plus a behaviour arm that
// authenticated, EVEN AS AN ADMIN, is refused INSERT / UPDATE / DELETE; (4) an admin-tier session reads the rows, a non-admin session and an
// INACTIVE admin see none (control: the count is 1 for the admin, so "0" is not vacuous); (5) service_role upserts (the re-tick replaces
// the row) and deletes; (6) the unique key refuses a duplicate (dmc, day, reviewer) and admits the same day for another reviewer;
// (7) deleting the DMC cascades; (8) the fingerprint column refuses a non-hex value.
// (9) sa_payroll_apply_day_reviews (spec 2.1a): upsert / re-tick / own-row-only delete, every call bumps day_review_rev, refuses a
// non-pending DMC with SP001 under the row lock (nothing written, rev unchanged), SP002 for an unknown DMC, and its EXECUTE grants
// (has_function_privilege: PUBLIC / anon / authenticated none, service_role yes; a real authenticated call is refused).
// (9b) the blank-draft INSERT rule (Codex recheck 2026-11-04 P2): the payload also replaces enforce_sa_payroll_dmc_columns; as a REAL authenticated session an ordinary
// draft insert succeeds, an explicit day_review_rev = 0 succeeds, an explicit nonzero day_review_rev (2147483647 and 1) is refused 42501, and an authenticated UPDATE of
// day_review_rev is refused; MUTATION: deleting `AND NEW.day_review_rev = 0` from the payload -> the nonzero-insert arm goes red.
// (10) TWO-CONNECTION RACES (the runner's `race: { s1, s2 }` form, real row locks): ORDER A - approve commits first, the overlapping tick is
// refused SP001 and writes nothing; ORDER B - an untick commits between the approver's check and its UPDATE, the CAS `AND day_review_rev = <rev read>`
// then matches 0 rows and the DMC stays pending.
// MUTATION arms: removing the table REVOKE -> the privilege arm goes red on its intended assertion; policy USING (true) -> the non-admin-read
// arm goes red; dropping is_active_user -> the inactive-admin arm goes red; removing the function REVOKE -> the function-grant arm goes red;
// removing the pending check -> race A goes red; removing the rev bump -> race B goes red (the race is real: the row lock alone is not enough); removing the draft-insert rev check -> the nonzero-insert arm goes red.
// The race seed (seedTicks) sets the starting revision WITHOUT the mutated function (direct superuser INSERT/UPDATE), so the rev-bump control starts from the same state as the
// passing arm (rev 1) and only the racing untick's missing increment can make it fail (Codex recheck 2026-11-04 P2).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { assert, id, asService, asAuth, asPostgres, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261104150000_sa_payroll_day_reviews.sql'
const payload = slice(MIG, '-- BEGIN DAY REVIEWS', '-- END DAY REVIEWS')
const T = 'public.sa_payroll_day_reviews'
const FN = 'public.sa_payroll_apply_day_reviews(uuid, uuid, jsonb, date[])'   // spelled exactly as in the migration's REVOKE/GRANT lines (the mutation matches text)

const mutate = (from, to, what) => {
  if (!payload.includes(from)) throw new Error(`control: ${what} not found in the migration payload`)
  return payload.replace(from, () => to)
}
const noRevoke = mutate(`revoke all on table ${T} from public, anon, authenticated;`, '-- revoke removed for the control arm', 'the REVOKE line')
const wideOpen = mutate('using ((select public.is_active_user()) and (select public.is_admin_tier()))', 'using (true)', 'the admin-tier policy predicate')
const noActive = mutate('(select public.is_active_user()) and ', '', 'the is_active_user predicate')
const noFnRevoke = mutate(`revoke all on function ${FN} from public, anon, authenticated;`, '-- function revoke removed for the control arm', 'the function REVOKE line')
const noPendingCheck = mutate(`if v_submitted is null or v_status <> 'pending' then`, 'if false then', 'the pending check')
const noRevBump = mutate('set day_review_rev = day_review_rev + 1', 'set day_review_rev = day_review_rev', 'the rev bump')
const noDraftRevCheck = mutate('AND NEW.day_review_rev = 0 THEN', 'THEN', 'the blank-draft day_review_rev check')
// The UPDATE branch of the guard (whole-row comparison) is what refuses an authenticated bump of day_review_rev; replace its RAISE with RETURN NEW.
const noUpdateRefusal = mutate("RAISE EXCEPTION 'Payroll DMCs can only be changed through the app (Submit, or an admin review); direct edits are not allowed.'\n    USING ERRCODE = '42501';", 'RETURN NEW;', 'the guard UPDATE-branch refusal')

const DMC = id(1)
const DMC_APPROVED = id(2)
const DMC_DRAFT = id(3)
const U_ADMIN = 11
const U_OTHER = 12
const U_ADMIN2 = 13
const U_INACTIVE = 14
const FP = 'a'.repeat(64)
const FP2 = 'b'.repeat(64)

const fixture = `
-- The runner creates service_role as a plain NOLOGIN role (no RLS bypass); the real one has BYPASSRLS. Without this every service-role write (the arms' own inserts and the
-- INVOKER function's inserts) would hit the reviews table's RLS, which has no write policy. Fixture-only (same line as 20261005150000-sa-payroll-dmc-window-unique.mjs):
-- the migration adds NO write policy, and the authenticated denial arms below stay as the boundary proof (Codex recheck 2026-11-04 P2).
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid $f$;
GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
GRANT SELECT ON public.profiles TO anon, authenticated, service_role;
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT coalesce(r && ARRAY['admin','super_admin'], false) $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $f$
  SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false) $f$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $f$
  SELECT coalesce((SELECT p.status = 'active' FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false) $f$;
-- Stub of the live table with every column the blank-draft guard reads (types as in 025 / 20261003100000); day_review_rev arrives with the payload.
CREATE TABLE public.sa_payroll_dmcs (id uuid PRIMARY KEY, sa_id uuid, submitted_at timestamptz, review_status text NOT NULL DEFAULT 'pending',
  reviewer_id uuid, reviewed_at timestamptz, reviewer_notes text,
  total_mcdo_hours numeric NOT NULL DEFAULT 0, total_operation_hours numeric NOT NULL DEFAULT 0, total_admin_hours numeric NOT NULL DEFAULT 0,
  source_fingerprint text, fingerprint_version integer, submitted_by uuid, approved_fingerprint text);
-- The live trigger, with a placeholder function: the payload's CREATE OR REPLACE installs the real (extended) guard body under it.
CREATE FUNCTION public.enforce_sa_payroll_dmc_columns() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;
CREATE TRIGGER trg_sa_payroll_dmcs_column_guard BEFORE INSERT OR UPDATE ON public.sa_payroll_dmcs FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_payroll_dmc_columns();
CREATE TABLE public.race_results (session text, outcome text);
INSERT INTO public.profiles (id, roles, status) VALUES ('${id(U_ADMIN)}', ARRAY['admin'], 'active'), ('${id(U_OTHER)}', ARRAY['supervisor','sa'], 'active'),
  ('${id(U_ADMIN2)}', ARRAY['super_admin'], 'active'), ('${id(U_INACTIVE)}', ARRAY['admin'], 'inactive');
INSERT INTO public.sa_payroll_dmcs (id, submitted_at, review_status) VALUES ('${DMC}', now(), 'pending'), ('${DMC_APPROVED}', now(), 'approved'), ('${DMC_DRAFT}', NULL, 'pending');
`

const row = (day, by, fp = FP) =>
  `INSERT INTO ${T} (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version) VALUES ('${DMC}', '${day}', '${id(by)}', '${fp}', 1);`
const refused = (sql, what) =>
  `DO $t$ BEGIN ${sql} RAISE EXCEPTION '${what} was allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $t$;`
const count = `(SELECT count(*) FROM ${T})`

// The grant boundary, asserted as PRIVILEGES. A denied INSERT proves nothing about the REVOKE: with the REVOKE removed the session role still holds
// INSERT and RLS (no insert policy) refuses it with the SAME 42501, so a "refused" helper stays green. has_table_privilege goes red.
const tablePrivileges = `${assert(`NOT has_table_privilege('authenticated', '${T}', 'INSERT') AND NOT has_table_privilege('authenticated', '${T}', 'UPDATE') AND NOT has_table_privilege('authenticated', '${T}', 'DELETE') AND NOT has_table_privilege('authenticated', '${T}', 'TRUNCATE')`, 'authenticated holds a write privilege')}
  ${assert(`NOT has_table_privilege('anon', '${T}', 'SELECT') AND NOT has_table_privilege('anon', '${T}', 'INSERT') AND NOT has_table_privilege('anon', '${T}', 'UPDATE') AND NOT has_table_privilege('anon', '${T}', 'DELETE')`, 'anon holds a privilege')}
  ${assert(`has_table_privilege('authenticated', '${T}', 'SELECT') AND has_table_privilege('service_role', '${T}', 'INSERT') AND has_table_privilege('service_role', '${T}', 'UPDATE') AND has_table_privilege('service_role', '${T}', 'DELETE') AND has_table_privilege('service_role', '${T}', 'SELECT')`, 'authenticated SELECT or the service_role verbs are missing')}`

const authWritesRefused = `${asService} ${row('2026-05-04', U_ADMIN)} ${asAuth(U_ADMIN)}
  ${refused(`INSERT INTO ${T} (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version) VALUES ('${DMC}', '2026-05-05', '${id(U_ADMIN)}', '${FP}', 1);`, 'authenticated INSERT')}
  ${refused(`UPDATE ${T} SET day_fingerprint = '${FP2}';`, 'authenticated UPDATE')}
  ${refused(`DELETE FROM ${T};`, 'authenticated DELETE')}
  ${asPostgres}
  ${assert(`${count} = 1 AND (SELECT day_fingerprint FROM ${T}) = '${FP}'`, 'a refused write changed the table')}`

const rlsRead = `${asService} ${row('2026-05-04', U_ADMIN)} ${asAuth(U_ADMIN)}
  ${assert(`${count} = 1`, 'an admin-tier session must read the rows')}
  ${asAuth(U_ADMIN2)}
  ${assert(`${count} = 1`, 'a super_admin (admin tier) session must read the rows')}
  ${asAuth(U_OTHER)}
  ${assert(`${count} = 0`, 'non-admin saw rows')}
  ${asAuth(U_INACTIVE)}
  ${assert(`${count} = 0`, 'inactive admin saw rows')}
  ${asPostgres}`

// ---- sa_payroll_apply_day_reviews ----
const up = (...days) => `'[${days.map((d) => `{"work_date":"${d}","day_fingerprint":"${FP}","day_fingerprint_version":1}`).join(',')}]'::jsonb`
const upFp2 = (d) => `'[{"work_date":"${d}","day_fingerprint":"${FP2}","day_fingerprint_version":1}]'::jsonb`
const NONE = `'[]'::jsonb`
const NODEL = `'{}'::date[]`
// Calls the function as service_role and asserts the returned rev.
const apply = (dmc, by, ups, dels, rev) =>
  `DO $t$ DECLARE r int; BEGIN r := public.sa_payroll_apply_day_reviews('${dmc}', '${id(by)}', ${ups}, ${dels}); IF r IS DISTINCT FROM ${rev} THEN RAISE EXCEPTION 'rev % expected ${rev}', r; END IF; END $t$;`
const mustRefuseState = (stmt, state, what) =>
  `DO $t$ BEGIN ${stmt} RAISE EXCEPTION 'NOT refused: ${what}'; EXCEPTION WHEN SQLSTATE '${state}' THEN NULL; END $t$;`
const revOf = (dmc) => `(SELECT day_review_rev FROM public.sa_payroll_dmcs WHERE id = '${dmc}')`

const applyCheck = `${asService}
  ${apply(DMC, U_ADMIN, up('2026-05-04', '2026-05-05'), NODEL, 1)}
  ${assert(`${count} = 2 AND ${revOf(DMC)} = 1`, 'tick-all must write two rows and bump the rev to 1')}
  ${apply(DMC, U_ADMIN2, up('2026-05-04'), NODEL, 2)}
  ${apply(DMC, U_ADMIN, upFp2('2026-05-04'), NODEL, 3)}
  ${assert(`${count} = 3 AND (SELECT day_fingerprint FROM ${T} WHERE work_date = '2026-05-04' AND reviewed_by = '${id(U_ADMIN)}') = '${FP2}'`, 'the re-tick must replace the reviewer row, not add one')}
  ${apply(DMC, U_ADMIN, NONE, `'{2026-05-04}'::date[]`, 4)}
  ${assert(`${count} = 2 AND EXISTS (SELECT 1 FROM ${T} WHERE work_date = '2026-05-04' AND reviewed_by = '${id(U_ADMIN2)}')`, 'an untick must delete ONLY the caller reviewer row')}
  ${apply(DMC, U_ADMIN, NONE, `'{2026-05-04}'::date[]`, 5)}
  ${assert(`${revOf(DMC)} = 5`, 'a no-op untick must still bump the rev (an approve that read the old rev may never match)')}
  ${asPostgres}`

const notPendingCheck = `${asService}
  ${mustRefuseState(`PERFORM public.sa_payroll_apply_day_reviews('${DMC_APPROVED}', '${id(U_ADMIN)}', ${up('2026-05-04')}, ${NODEL});`, 'SP001', 'tick on an APPROVED dmc')}
  ${mustRefuseState(`PERFORM public.sa_payroll_apply_day_reviews('${DMC_DRAFT}', '${id(U_ADMIN)}', ${up('2026-05-04')}, ${NODEL});`, 'SP001', 'tick on an unsubmitted dmc')}
  ${mustRefuseState(`PERFORM public.sa_payroll_apply_day_reviews('${DMC_APPROVED}', '${id(U_ADMIN)}', ${NONE}, '{2026-05-04}'::date[]);`, 'SP001', 'untick on an APPROVED dmc')}
  ${mustRefuseState(`PERFORM public.sa_payroll_apply_day_reviews('${id(99)}', '${id(U_ADMIN)}', ${up('2026-05-04')}, ${NODEL});`, 'SP002', 'unknown dmc')}
  ${assert(`${count} = 0 AND ${revOf(DMC_APPROVED)} = 0 AND ${revOf(DMC_DRAFT)} = 0`, 'a refused call wrote rows or bumped the rev')}
  ${asPostgres}`

const fnGrants = `${assert(`NOT has_function_privilege('public', '${FN}', 'EXECUTE') AND NOT has_function_privilege('anon', '${FN}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${FN}', 'EXECUTE')`, 'a session role (or PUBLIC) can execute the day-review function')}
  ${assert(`has_function_privilege('service_role', '${FN}', 'EXECUTE')`, 'service_role cannot execute the day-review function')}
  ${asAuth(U_ADMIN)}
  ${mustRefuseState(`PERFORM public.sa_payroll_apply_day_reviews('${DMC}', '${id(U_ADMIN)}', ${up('2026-05-04')}, ${NODEL});`, '42501', 'an authenticated admin calling the function')}
  ${asPostgres}`

// ---- two-connection races (runner: arm.race = { s1, s2 }; application_name race_s1 / race_s2) ----
// s1 holds its transaction (and the DMC row lock it took) until s2 is seen BLOCKED on it; only then commits. If s2 never blocks, the race did not happen.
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
// s2 first waits (as superuser) until s1 has WRITTEN (its transaction holds an xid, i.e. the DMC row lock), so a slow s1 connect can never let s2 win.
const S2_GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'race_s1' AND backend_xid IS NOT NULL) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took the row lock';
END $g$;`
const recorded = (who, stmt) => `DO $x$ BEGIN ${stmt} INSERT INTO public.race_results VALUES ('${who}', 'ok');
  EXCEPTION WHEN OTHERS THEN INSERT INTO public.race_results VALUES ('${who}', SQLSTATE); END $x$;`
// The approver's CAS exactly as the actions write it: pending + the rev it READ together with the reviews it checked.
const casApprove = (rev) => `DO $x$ DECLARE n int; BEGIN
  UPDATE public.sa_payroll_dmcs SET review_status = 'approved' WHERE id = '${DMC}' AND review_status = 'pending' AND day_review_rev = ${rev};
  GET DIAGNOSTICS n = ROW_COUNT; INSERT INTO public.race_results VALUES ('s2', 'rows:' || n); END $x$;`
// Seeded WITHOUT the function under test: a mutated function (no rev bump, no pending check) must not change the race's starting state. Two reviewer rows + rev set to 1 directly
// as the fixture superuser, then asserted, so a control that dies here is a seed error and never the named race failure.
const seedTicks = `${asPostgres} ${row('2026-05-04', U_ADMIN)} ${row('2026-05-05', U_ADMIN)}
  UPDATE public.sa_payroll_dmcs SET day_review_rev = 1 WHERE id = '${DMC}';
  ${assert(`${count} = 2 AND ${revOf(DMC)} = 1`, 'race seed: expected two ticks at rev 1')}`

// ORDER A: the approval commits first; the tick that was in flight is refused under the lock and writes nothing.
const raceApproveThenTick = {
  s1: `BEGIN; ${asService} UPDATE public.sa_payroll_dmcs SET review_status = 'approved' WHERE id = '${DMC}' AND review_status = 'pending' AND day_review_rev = 1; ${WAIT_FOR_S2} COMMIT;`,
  s2: `${S2_GATE} ${asService} ${recorded('s2', `PERFORM public.sa_payroll_apply_day_reviews('${DMC}', '${id(U_ADMIN2)}', ${up('2026-05-04')}, ${NODEL});`)}`,
}
const raceApproveThenTickCheck = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'SP001'`, 'race A: a tick that arrives after the approval must be refused with SP001')}
${assert(`${count} = 2 AND NOT EXISTS (SELECT 1 FROM ${T} WHERE reviewed_by = '${id(U_ADMIN2)}')`, 'race A: the refused tick must write nothing')}
${assert(`(SELECT review_status FROM public.sa_payroll_dmcs WHERE id = '${DMC}') = 'approved' AND ${revOf(DMC)} = 1`, 'race A: the approval must stand and the rev must not move')}`

// ORDER B: the approver checked its ticks at rev 1; an untick commits before its UPDATE -> the CAS matches 0 rows, the DMC stays pending.
const raceUntickThenApprove = {
  s1: `BEGIN; ${asService} SELECT public.sa_payroll_apply_day_reviews('${DMC}', '${id(U_ADMIN)}', ${NONE}, '{2026-05-05}'::date[]); ${WAIT_FOR_S2} COMMIT;`,
  s2: `${S2_GATE} ${asService} ${casApprove(1)}`,
}
const raceUntickThenApproveCheck = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'rows:0'`, 'race B: the approve CAS must match 0 rows after an untick bumped the rev')}
${assert(`(SELECT review_status FROM public.sa_payroll_dmcs WHERE id = '${DMC}') = 'pending' AND ${revOf(DMC)} = 2 AND ${count} = 1`, 'race B: the DMC must stay pending, rev 2, one tick left')}`

// ---- the blank-draft INSERT rule (extended guard; real authenticated session, trigger fires on the stub table) ----
const D1 = id(4), D2 = id(5)
const draftInsert = (dmc, rev) => `INSERT INTO public.sa_payroll_dmcs (id${rev === undefined ? '' : ', day_review_rev'}) VALUES ('${dmc}'${rev === undefined ? '' : `, ${rev}`});`
const draftGuard = `${asAuth(U_OTHER)}
  ${draftInsert(D1)}
  ${draftInsert(D2, 0)}
  ${refused(draftInsert(id(7), 2147483647), 'a nonzero day_review_rev draft insert (2147483647)')}
  ${refused(draftInsert(id(8), 1), 'a nonzero day_review_rev draft insert (1)')}
  ${refused(`UPDATE public.sa_payroll_dmcs SET day_review_rev = 99 WHERE id = '${D1}';`, 'an authenticated UPDATE of day_review_rev')}
  ${asPostgres}
  ${assert(`(SELECT count(*) FROM public.sa_payroll_dmcs WHERE id IN ('${D1}', '${D2}') AND day_review_rev = 0) = 2 AND NOT EXISTS (SELECT 1 FROM public.sa_payroll_dmcs WHERE id IN ('${id(7)}', '${id(8)}'))`, 'the two ordinary drafts must exist at rev 0 and the refused ones must not')}`

export default {
  fixture,
  payload,
  arms: [
    {
      name: 'shape: columns, unique key, index, RLS on, exactly one SELECT policy, no other verb policy',
      check: `${assert(`(SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sa_payroll_day_reviews' AND column_name IN ('id','dmc_id','work_date','reviewed_by','reviewed_at','day_fingerprint','day_fingerprint_version') AND is_nullable = 'NO') = 7`, 'seven NOT NULL columns expected')}
        ${assert(`EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sa_payroll_day_reviews_dmc_day_reviewer_key' AND contype = 'u')`, 'unique key missing')}
        ${assert(`EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'sa_payroll_day_reviews_dmc_reviewer_idx')`, 'index missing')}
        ${assert(`(SELECT relrowsecurity FROM pg_class WHERE oid = '${T}'::regclass)`, 'RLS is off')}
        ${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_day_reviews') = 1 AND (SELECT cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_payroll_day_reviews') = 'SELECT'`, 'exactly one SELECT policy expected')}`,
      expect: 'pass',
    },
    {
      name: 'anon holds no privilege at all and is refused every verb',
      check: `${tablePrivileges}
        ${asService} ${row('2026-05-04', U_ADMIN)}
        RESET ROLE; SET ROLE anon;
        ${refused(`SELECT count(*) FROM ${T};`, 'anon SELECT')}
        ${refused(`DELETE FROM ${T};`, 'anon DELETE')}
        ${asPostgres}`,
      expect: 'pass',
    },
    { name: 'PRIVILEGES: authenticated holds SELECT only, anon nothing, service_role the four verbs (has_table_privilege)', check: tablePrivileges, expect: 'pass' },
    { name: 'authenticated, even as an admin-tier user, is refused INSERT / UPDATE / DELETE (42501) and nothing changes', check: authWritesRefused, expect: 'pass' },
    { name: 'an admin-tier session reads the rows; a non-admin session and an INACTIVE admin see none (control: the admin count is 1)', check: rlsRead, expect: 'pass' },
    // ---- sa_payroll_apply_day_reviews (spec 2.1a) ----
    { name: 'apply_day_reviews: tick-all, another reviewer, re-tick replaces, untick deletes only the caller row, every call bumps the rev', check: applyCheck, expect: 'pass' },
    { name: 'apply_day_reviews: refuses an approved / unsubmitted DMC with SP001 (tick AND untick) and an unknown DMC with SP002; nothing written, rev unchanged', check: notPendingCheck, expect: 'pass' },
    { name: 'apply_day_reviews: EXECUTE is held by service_role only (has_function_privilege); a real authenticated call is refused 42501', check: fnGrants, expect: 'pass' },
    { name: 'RACE A (approve first): an overlapping tick blocks on the DMC row lock, then is refused SP001 and writes nothing', inject: seedTicks, race: raceApproveThenTick, check: raceApproveThenTickCheck, expect: 'pass' },
    { name: 'RACE B (untick between check and UPDATE): the approve CAS on day_review_rev matches 0 rows; the DMC stays pending', inject: seedTicks, race: raceUntickThenApprove, check: raceUntickThenApproveCheck, expect: 'pass' },
    { name: 'draft insert: an ordinary draft and an explicit day_review_rev = 0 succeed; a nonzero rev (2147483647, 1) and an authenticated UPDATE of the rev are refused 42501', check: draftGuard, expect: 'pass' },
    {
      name: 'service_role: a re-tick (upsert on the unique key) replaces the row; delete works',
      check: `${asService} ${row('2026-05-04', U_ADMIN)}
        INSERT INTO ${T} (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version) VALUES ('${DMC}', '2026-05-04', '${id(U_ADMIN)}', '${FP2}', 1)
          ON CONFLICT (dmc_id, work_date, reviewed_by) DO UPDATE SET day_fingerprint = EXCLUDED.day_fingerprint, reviewed_at = now();
        ${assert(`${count} = 1 AND (SELECT day_fingerprint FROM ${T}) = '${FP2}'`, 'the re-tick must replace the row, not add one')}
        DELETE FROM ${T};
        ${assert(`${count} = 0`, 'service_role DELETE failed')}
        ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: 'unique key: a duplicate (dmc, day, reviewer) is refused (23505); the same day for ANOTHER reviewer is admitted',
      check: `${asService} ${row('2026-05-04', U_ADMIN)}
        ${row('2026-05-04', U_ADMIN2)}
        ${assert(`${count} = 2`, 'a second reviewer must be able to tick the same day')}
        DO $t$ BEGIN ${row('2026-05-04', U_ADMIN)} RAISE EXCEPTION 'duplicate was allowed'; EXCEPTION WHEN unique_violation THEN NULL; END $t$;
        ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: 'deleting the DMC cascades to its day reviews',
      check: `${asService} ${row('2026-05-04', U_ADMIN)} ${row('2026-05-05', U_ADMIN)}
        DELETE FROM public.sa_payroll_dmcs WHERE id = '${DMC}';
        ${assert(`${count} = 0`, 'reviews survived the DMC delete')}
        ${asPostgres}`,
      expect: 'pass',
    },
    {
      name: 'a fingerprint that is not 64 hex characters is refused (23514)',
      check: `${asService}
        DO $t$ BEGIN ${row('2026-05-04', U_ADMIN, 'not-a-hash')} RAISE EXCEPTION 'bad fingerprint was allowed'; EXCEPTION WHEN check_violation THEN NULL; END $t$;
        ${asPostgres}`,
      expect: 'pass',
    },
    // Each control names the assertion it must fail ON (expectError), so a control that dies for another reason is red.
    // NOTE: the old control ran authWritesRefused with the REVOKE removed and expected 'authenticated INSERT was allowed' - it could never fire, because
    // RLS (no insert policy) refuses the INSERT with the same 42501 and `refused` swallows it. The privilege arm is the real boundary proof.
    { name: 'MUTATION: removing the table REVOKE -> the PRIVILEGE arm goes red', payload: noRevoke, check: tablePrivileges, expectError: 'authenticated holds a write privilege' },
    { name: 'MUTATION: policy USING (true) -> the non-admin-read arm goes red', payload: wideOpen, check: rlsRead, expectError: 'non-admin saw rows' },
    { name: 'MUTATION: dropping is_active_user from the policy -> the inactive-admin arm goes red', payload: noActive, check: rlsRead, expectError: 'inactive admin saw rows' },
    { name: 'MUTATION: removing the function REVOKE -> the function-grant arm goes red', payload: noFnRevoke, check: fnGrants, expectError: 'can execute the day-review function' },
    { name: 'MUTATION: removing the pending check -> RACE A goes red (a tick lands after the approval)', payload: noPendingCheck, inject: seedTicks, race: raceApproveThenTick, check: raceApproveThenTickCheck, expectError: 'race A: a tick that arrives after the approval must be refused' },
    { name: 'MUTATION: removing the rev bump -> RACE B goes red (the CAS matches and approves with a tick missing)', payload: noRevBump, inject: seedTicks, race: raceUntickThenApprove, check: raceUntickThenApproveCheck, expectError: 'race B: the approve CAS must match 0 rows' },
    { name: 'MUTATION: removing the day_review_rev = 0 draft check -> the nonzero-insert arm goes red (a session can seed the counter)', payload: noDraftRevCheck, check: draftGuard, expectError: 'a nonzero day_review_rev draft insert (2147483647) was allowed' },
    { name: 'MUTATION: replacing the guard UPDATE-branch refusal with RETURN NEW -> the authenticated-UPDATE-of-day_review_rev assertion goes red (inserts still pass)', payload: noUpdateRefusal, check: draftGuard, expectError: 'an authenticated UPDATE of day_review_rev was allowed' },
  ],
}
