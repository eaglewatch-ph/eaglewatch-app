// scripts/sql-arms/20261230100000-account-link-delete-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// link_account_to_employee / delete_pending_account / the one-holder-per-account trigger (20261230100000..300): the CROSS-SESSION
// proofs. The sequential cases (every refusal, the move, the patch, the grants) are the pgTAP files; this spec holds what one session
// cannot show: what overlapping transactions on ONE login leave behind.
//
// HARNESS (the dblink holder / arm pattern of 20261112100000-reclassify-employee-race.mjs). The check session opens dblink sessions
// ('holder', 'arm', 'probe', 'bar', 'off', 'lnk'), drives them in a fixed order and judges COMMITTED state. Nothing is timed by
// sleeping: every wait is "until blocked" or "until finished", bounded, and a race that did not happen fails the arm. The world is a
// minimal fixture (auth.users / auth.identities, profiles, employees with the real office unique index) with the REAL migration text of the trigger, the FINAL
// link function (20270116150000, the one installed) and the delete function, the real has_admin_tier_role, and the offboarding trigger body as on prod.
//
//   1  TWO ADMINS, ONE ACCOUNT. Catches: two admins linking the same already-active login to different employees at once, leaving it
//      on two rows. holder: link to E1, uncommitted; arm: link to E2 from a snapshot read BEFORE the holder wrote, seen waiting on
//      the profile lock (a third session proves it holds no employee row yet); commit -> arm gets changed/holders, one holder. The two
//      admins are DIFFERENT profiles (fx.adm / fx.adm2), so a regression that locked only the actor row would show: the arm would
//      take its employee row before the account's profile and fail the NOWAIT probe.
//      CONTROL: the historical state (trigger off, per-table writes, no profile lock) ends with the account on two rows.
//   3  OFFBOARD vs LINK. Catches: a link that moves an ACTIVE account while the source employee is being offboarded leaving an active
//      login on a resigned employee, or hanging. The status UPDATE holds the employee row and its trigger wants the profile; the link
//      holds the profile and wants the employee row: a lock cycle. Exactly one dies 40P01 (the app shows retry text), the survivor
//      commits, and no active profile sits on a terminal-status employee.
//   5  HR SAVE vs LINK. Catches: the HR form (a plain employees UPDATE, no function) adding the login to a second employee while a
//      link of it is in flight. holder: the link, uncommitted; arm: UPDATE linked_user_ids on another row, waits on the profile lock
//      inside the trigger; after commit it is refused account_already_linked, one holder.
//   6  HR SAVE vs HR SAVE, same NEW address. Catches: two writers filing one unfiled address on two employees (the email trigger's
//      lookup cannot see an uncommitted row, and no unique constraint spans email and emails[]). holder: files X on E1, uncommitted;
//      arm: files X on E2, waits on the per-address advisory lock; after commit the email trigger refuses it (23505), X on E1 only.
//   7  HR SAVE vs LINK, same NEW address. Catches: the link's add_email filed on the target while an HR save files it on another,
//      non-holder employee. holder: HR files X on E1, uncommitted; arm: link of an account (add_email X) to E2 waits on the same
//      lock; after commit it returns email_conflict and writes nothing.
//   9  DELETE vs LINK. Catches: delete_pending_account skipping the profile lock and deleting a login that
//      a link of it has just attached to an employee. The link and the delete are DIFFERENT admins (fx.adm2() / fx.adm()), so a delete
//      that locked only its actor's row, then read the account unlocked, would not wait and would delete the login. holder: the link of a
//      PENDING login, uncommitted; arm: the delete, prepared from the
//      pending snapshot read BEFORE the holder wrote, seen waiting on the holder; after commit it answers changed (the login is active
//      now), the auth.users row still exists and the login still sits on the employee.
//  10  HR RESTRICTION vs CONTACT-NUMBER REPLACE (the step-3 re-check alone: the K trigger is disabled here, because a writer holding the employee row
//      and then inserting the restriction would wait on the replace's K and deadlock; K itself is arms 11 / 12). Catches: the replace deciding the actor's Human Resources edit right BEFORE it waits for the
//      employee row lock and writing the number after it, so a `write` restriction on human-resources committed during that wait is ignored.
//      holder: holds the employee row lock; arm: a replace by an admin whose only classification is unrestricted, seen waiting on the holder;
//      holder: commits the restriction and releases; the arm answers forbidden/contact_number and the number on file is unchanged.
//  11  HR RESTRICTION PENDING vs CONTACT-NUMBER REPLACE (#3476, R4-B1 of #3469). Catches: the replace deciding the Human Resources edit right from committed rows
//      only, so a `write` restriction another session has INSERTed (uncommitted) is invisible to it and commits before the number is written. holder: INSERTs a `write`
//      restriction on human-resources for the actor's only classification, uncommitted (its statement trigger holds the advisory key K exclusively); arm: the replace by
//      that actor, seen waiting on K (wait_event advisory) before it takes any profile or employee lock; holder: commits; the arm answers forbidden/contact_number and the
//      number on file is unchanged. A test-local barrier trigger on the number UPDATE proves the arm never reached the write.
//      CONTROL: the PRE-FIX body (20270201123000) with the same schedule is not blocked, parks at the barrier, the restriction commits, the barrier is released and the
//      number is written after the revocation (the harness reports that bug; it must not pass silently).
//  12  REPLACE PENDING vs HR RESTRICTION (the reverse order; the allow arm). Catches: a replace that does NOT hold K to its commit, so a restriction write slips in between
//      its check and its write. holder: an allowed replace by an unrestricted admin, uncommitted, holds K SHARED (pg_locks); a restriction INSERT in another session is seen
//      waiting; the link commits; the restriction then proceeds and commits. The number IS the replaced one and the restriction is on file.
//   8  ISOLATION. Catches: a REPEATABLE READ writer passing the holder / email re-reads on a stale snapshot. The one-holder trigger (an
//      HR-style alias save), the email trigger (a save of a new address), link_account_to_employee and delete_pending_account each refuse a non-READ-COMMITTED transaction and write nothing.
import fs from 'node:fs'

const TRIGGER_MIG = fs.readFileSync('supabase/migrations/20261230100000_employees_one_holder_per_account.sql', 'utf8')
// The link function INSTALLED today is the LAST definition of it: 20261230100100 created it, 20270108100000 restated it, and 20270116150000 restated it
// again (adding the self-sign-up refusal that reads auth.users / auth.identities). A spec that loaded the first body would stay green on a lock-order
// regression confined to the current one (#3101). Specs may not list a directory (scripts/lib/sql-arms-completeness.mjs), so the file is pinned here and
// scripts/__tests__/sql-arms-account-link-final.test.ts fails when a later migration replaces the function again.
const LINK_FINAL_MIG = 'supabase/migrations/20270206100000_link_account_hr_edit_right_lock.sql'
// the body BEFORE the K lock (20270201123000): the arm-11 control loads it over the final one and must show the bug
const LINK_PREFIX_MIG = 'supabase/migrations/20270201123000_link_account_replace_contact_number.sql'
const DELETE_MIG = fs.readFileSync('supabase/migrations/20261230100200_delete_pending_account_atomic.sql', 'utf8')
const OFFBOARD_MIG = fs.readFileSync('supabase/migrations/20260603160001_offboard_account_revoke.sql', 'utf8')
const TIER_MIG = 'supabase/migrations/20261012200000_admin_tier_helpers.sql'

const sliceFile = (file, from, to) => {
  const ls = fs.readFileSync(file, 'utf8').split('\n')
  const a = ls.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found in ${file}: ${from}`)
  const b = ls.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return ls.slice(a, b + 1).join('\n')
}
// The link body also reads the actor's admin_classifications and, for a contact-number replace, calls resignation_section_edit_ok (20270114100200),
// which reads admin_section_restrictions (20260525100100 + the restricted_action column of 20260525130000): both are modelled below, minimal.
const SECTION_EDIT_FN = sliceFile('supabase/migrations/20270114100200_resignation_sweep_people.sql', 'CREATE OR REPLACE FUNCTION public.resignation_section_edit_ok(', '$$;')
const tierFn = sliceFile(TIER_MIG, 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role(', '$fn$;')

// the email trigger's binding (20260521010000); its function is restated in TRIGGER_MIG
const EMAIL_TRG = sliceFile('supabase/migrations/20260521010000_employee_email_uniqueness_trigger.sql', 'DROP TRIGGER IF EXISTS trg_check_employee_email_uniqueness', 'EXECUTE FUNCTION')
// the function through its EXECUTE grants, not the file (a migration may restate more than this function)
const LINK_FN = sliceFile(LINK_FINAL_MIG, 'CREATE OR REPLACE FUNCTION public.link_account_to_employee(', 'GRANT EXECUTE ON FUNCTION public.link_account_to_employee(')
// the pre-fix body only (no REVOKE / GRANT: CREATE OR REPLACE keeps the ACL the payload set)
const LINK_PREFIX_FN = sliceFile(LINK_PREFIX_MIG, 'CREATE OR REPLACE FUNCTION public.link_account_to_employee(', '$$;')
// K (#3476): the statement trigger every restriction writer runs, as installed by 20270116100700 (the key a replace now takes shared)
const K_FN = sliceFile('supabase/migrations/20270116100700_website_leads_scaffold_client_rpc.sql', 'CREATE OR REPLACE FUNCTION public.website_leads_lock_edit_right()', '$fn$;')
const K_TRG = sliceFile('supabase/migrations/20270116100700_website_leads_scaffold_client_rpc.sql', 'DROP TRIGGER IF EXISTS trg_admin_section_restrictions_lock_edit_right', 'EXECUTE FUNCTION public.website_leads_lock_edit_right();')
const PAYLOAD = [TRIGGER_MIG, EMAIL_TRG, LINK_FN, DELETE_MIG].join('\n')
const BARRIER_KEY = 7230100001
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=acl_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
-- the columns the final link body reads for its self-sign-up refusal (#2598 / R6-F2): confirmation mail sent + a password, an email change, a foreign identity
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, confirmation_sent_at timestamptz, encrypted_password text, email_change_sent_at timestamptz);
CREATE TABLE auth.identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE, provider text NOT NULL, identity_data jsonb);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'pending', roles text[] NOT NULL DEFAULT '{}', email text, profile_form_submitted_at timestamptz,
  admin_classifications text[] NOT NULL DEFAULT '{}', contact_number text);
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL DEFAULT 'all' CHECK (restricted_action IN ('all', 'read', 'write')),
  PRIMARY KEY (classification, section_key, restricted_action));
${SECTION_EDIT_FN}
${K_FN}
${K_TRG}
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_type text NOT NULL DEFAULT 'guard', status text NOT NULL DEFAULT 'on_duty',
  guard_code text, position text, full_name text, employment_type text, first_name text, middle_name text, last_name text, suffix text,
  contact_number text, email text, emails text[] NOT NULL DEFAULT '{}', user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
-- the real office unique index (20260710083517)
CREATE UNIQUE INDEX employees_office_user_id_uniq ON public.employees (user_id) WHERE employee_type = 'office';
${tierFn}
-- the offboarding trigger as on prod: a terminal status turns the linked profiles inactive
${OFFBOARD_MIG}
-- Mimic Supabase: functions created in public are born executable by every API role; the migrations' REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION fx.e(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('e9e9e9e9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.a(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('a9a9a9a9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.adm() RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT 'ad9ad9ad-0000-4000-8000-000000000001'::uuid $f$;
CREATE FUNCTION fx.adm2() RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT 'ad9ad9ad-0000-4000-8000-000000000002'::uuid $f$;
-- a classified admin (no super_admin / department_manager role): the replace falls to resignation_section_edit_ok over this classification
CREATE FUNCTION fx.adm3() RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT 'ad9ad9ad-0000-4000-8000-000000000003'::uuid $f$;
INSERT INTO public.profiles (id, status, roles) VALUES (fx.adm(), 'active', '{admin}'), (fx.adm2(), 'active', '{admin}');
INSERT INTO public.profiles (id, status, roles, admin_classifications) VALUES (fx.adm3(), 'active', '{admin}', '{acl_hr}');

-- an active guard login n; an employee n (optionally already holding login p_acct as its primary account)
CREATE FUNCTION fx.mkacct(n int) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.profiles (id, status, roles, email) VALUES (fx.a(n), 'active', '{guard}', 'acl' || n || '@example.invalid') $f$;
CREATE FUNCTION fx.mk(n int, p_acct int DEFAULT NULL) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.employees (id, guard_code, position, user_id) VALUES (fx.e(n), 'ACL' || n, 'Security Guard', CASE WHEN p_acct IS NULL THEN NULL ELSE fx.a(p_acct) END) $f$;

-- the link call as the server action sends it: the snapshot is read from the LIVE rows at the moment this is called
CREATE FUNCTION fx.link_sql(p_acct int, p_emp int, p_actor uuid DEFAULT fx.adm(), p_patch jsonb DEFAULT '{}', p_expect_extra jsonb DEFAULT '{}') RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.link_account_to_employee(%L, %L, %L, ''primary'', %L, %L, %L)::text', p_actor, fx.a(p_acct), fx.e(p_emp), p.roles, p_patch::text,
    (jsonb_build_object('profile_status', p.status, 'profile_form_submitted_at', p.profile_form_submitted_at, 'profile_roles', to_jsonb(p.roles), 'employee_status', e.status, 'employee_type', e.employee_type,
      'position', e.position, 'user_id', e.user_id, 'linked_user_ids', to_jsonb(e.linked_user_ids), 'guard_code', e.guard_code,
      'holder_ids', (SELECT COALESCE(jsonb_agg(h.id ORDER BY h.id), '[]'::jsonb) FROM public.employees h
                      WHERE h.user_id = fx.a(p_acct) OR h.linked_user_ids @> ARRAY[fx.a(p_acct)])) || p_expect_extra)::text)
    FROM public.profiles p, public.employees e WHERE p.id = fx.a(p_acct) AND e.id = fx.e(p_emp) $f$;
-- the HR form's write: a plain UPDATE adding the login as an alias, no function
CREATE FUNCTION fx.hr_alias_sql(p_acct int, p_emp int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.employees SET linked_user_ids = array_append(linked_user_ids, %L) WHERE id = %L', fx.a(p_acct), fx.e(p_emp)) $f$;
-- HR files an address on an employee: a plain UPDATE, no function
CREATE FUNCTION fx.hr_email_sql(p_emp int, p_addr text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.employees SET email = %L WHERE id = %L', p_addr, fx.e(p_emp)) $f$;
-- the delete call as the single-account action sends it
CREATE FUNCTION fx.del_sql(p_acct int, p_status text DEFAULT 'active') RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.delete_pending_account(%L, %L, ''{guard}'', %L, NULL)::text', fx.adm(), fx.a(p_acct), p_status) $f$;
-- the HISTORICAL link (control): separate per-table writes, no profile lock first
CREATE FUNCTION fx.old_link(p_acct int, p_emp int) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  UPDATE public.employees SET user_id = NULL WHERE user_id = fx.a(p_acct) AND id <> fx.e(p_emp);
  UPDATE public.employees SET user_id = fx.a(p_acct) WHERE id = fx.e(p_emp);
  UPDATE public.profiles SET status = 'active', roles = '{guard}' WHERE id = fx.a(p_acct);
  RETURN 'ok';
END $f$;

-- ---- the dblink sessions (as in the reclassify spec) ----
CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'acl_' || p_waiter AND h.application_name = 'acl_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- blocked on anything OR finished (bounded): a control with no locks may run straight through
CREATE FUNCTION fx.wait_parked_or_done(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF dblink_is_busy(p_label) = 0 THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'acl_' || p_label AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % neither blocked nor finished', p_label;
END $f$;
CREATE FUNCTION fx.try_lock(p_label text, p_sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN PERFORM * FROM dblink(p_label, p_sql) AS t(r text); RETURN 'ok';
EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE; END $f$;
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;
-- wait (bounded) until one of two statements ends, then let the survivor end too and record both
CREATE FUNCTION fx.settle(p_a text, p_a_step text, p_b text, p_b_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_a) = 0 OR dblink_is_busy(p_b) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  PERFORM fx.finish(p_a, p_a_step);
  PERFORM fx.finish(p_b, p_b_step);
END $f$;

-- readers
CREATE FUNCTION fx.nholders(p_acct int) RETURNS int LANGUAGE sql AS $f$
  SELECT count(*)::int FROM public.employees WHERE user_id = fx.a(p_acct) OR linked_user_ids @> ARRAY[fx.a(p_acct)] $f$;
CREATE FUNCTION fx.uid(n int) RETURNS uuid LANGUAGE sql AS $f$ SELECT user_id FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.estatus(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.pstatus(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.profiles WHERE id = fx.a(n) $f$;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

// 1: the holder's link (uncommitted) and the arm's link of the same login to another employee, both from snapshots read before either wrote
const schedule1 = (acct, a, b) => `
${open('holder', 'arm', 'probe')}
CREATE TEMP TABLE sql1 AS SELECT fx.link_sql(${acct}, ${a}) AS h, fx.link_sql(${acct}, ${b}, fx.adm2()) AS a;
SELECT fx.exec('holder', 'BEGIN');
CREATE TEMP TABLE h1 AS SELECT fx.call('holder', (SELECT h FROM sql1)) AS r;
SELECT fx.send('arm', 'a1', (SELECT a FROM sql1));
SELECT fx.wait_blocked('arm', 'holder');
CREATE TEMP TABLE probe_res AS SELECT fx.try_lock('probe', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE NOWAIT', fx.e(${b}))) AS r;
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a1');`
// 1 control: the old writes, same shape; B has no lock to wait on until its profile write, so "parked or done"
const schedule1Old = (acct, a, b) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', 'SELECT fx.old_link(${acct}, ${a})');
SELECT fx.send('arm', 'a1', 'SELECT fx.old_link(${acct}, ${b})');
SELECT fx.wait_parked_or_done('arm');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a1');`

// 3: the offboarding UPDATE is parked after its row lock (test-local barrier trigger); the link queues on that row holding the profile;
// releasing the barrier lets the offboarding trigger reach the profile
const schedule3 = (acct, src, dst) => `
${open('bar', 'off', 'lnk')}
CREATE TEMP TABLE sql3 AS SELECT fx.link_sql(${acct}, ${dst}) AS l;
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.send('off', 'off', format('UPDATE public.employees SET status = ''resigned'' WHERE id = %L', fx.e(${src})));
SELECT fx.wait_blocked('off', 'bar');
SELECT fx.send('lnk', 'lnk', (SELECT l FROM sql3));
SELECT fx.wait_blocked('lnk', 'off');
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.settle('off', 'off', 'lnk', 'lnk');`
// the barrier fires on the status UPDATE before trg_revoke_account_on_offboard (AFTER triggers run in name order)
const barrierTrigger = `
CREATE FUNCTION public.acl_t_barrier() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); RETURN NULL; END $f$;
CREATE TRIGGER aaa_acl_t_barrier AFTER UPDATE OF status ON public.employees FOR EACH ROW
  WHEN (new.status = 'resigned') EXECUTE FUNCTION public.acl_t_barrier();`

// 5: the holder's link (uncommitted); the HR-style alias UPDATE of another employee waits in the trigger for the profile
const schedule5 = (acct, a, b) => `
${open('holder', 'arm')}
CREATE TEMP TABLE sql5 AS SELECT fx.link_sql(${acct}, ${a}) AS h;
SELECT fx.exec('holder', 'BEGIN');
CREATE TEMP TABLE h5 AS SELECT fx.call('holder', (SELECT h FROM sql5)) AS r;
SELECT fx.send('arm', 'a5', fx.hr_alias_sql(${acct}, ${b}));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a5');`

// 6 / 7: the holder files X on E1 (uncommitted); the arm files the same NEW address on another employee and waits on the advisory lock
const schedule6 = (a, b) => `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', fx.hr_email_sql(${a}, 'shared@example.invalid'));
SELECT fx.send('arm', 'a6', fx.hr_email_sql(${b}, 'shared@example.invalid'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a6');`
const schedule7 = (acct, a, b) => `
${open('holder', 'arm')}
CREATE TEMP TABLE sql7 AS SELECT fx.link_sql(${acct}, ${b}, fx.adm2(), '{"add_email":"shared@example.invalid"}') AS l;
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', fx.hr_email_sql(${a}, 'shared@example.invalid'));
SELECT fx.send('arm', 'a7', (SELECT l FROM sql7));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a7');`
// 9: the holder's link of a pending login (uncommitted); the delete, prepared from the pending snapshot, waits on the profile lock
const schedule9 = (acct, emp) => `
${open('holder', 'arm')}
CREATE TEMP TABLE sql9 AS SELECT fx.link_sql(${acct}, ${emp}, fx.adm2()) AS h, fx.del_sql(${acct}, 'pending') AS d;
SELECT fx.exec('holder', 'BEGIN');
CREATE TEMP TABLE h9 AS SELECT fx.call('holder', (SELECT h FROM sql9)) AS r;
SELECT fx.send('arm', 'a9', (SELECT d FROM sql9));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a9');`
// 10: the holder holds the employee row lock; the replace (prepared while the classification is unrestricted) waits on it; the holder commits a
// write restriction on human-resources for that classification and releases
const schedule10 = (acct, emp) => `
${open('holder', 'arm')}
CREATE TEMP TABLE sql10 AS SELECT fx.link_sql(${acct}, ${emp}, fx.adm3(), '{"replace_contact_number":"0900 001 0002"}', '{"contact_number":null}') AS l;
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE', fx.e(${emp})));
SELECT fx.send('arm', 'a10', (SELECT l FROM sql10));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', $q$INSERT INTO public.admin_section_restrictions (classification, section_key, restricted_action) VALUES ('acl_hr', 'human-resources', 'write')$q$);
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a10');`
// 11: the holder INSERTs a write restriction on human-resources for adm3's only classification and leaves it UNCOMMITTED (its statement trigger takes K
// exclusively); a barrier session parks any number UPDATE (test-local trigger); the replace is prepared while the classification is unrestricted.
// `parked` is the wait after the send: the fixed body waits on the holder (K), the pre-fix control parks at the barrier.
const phoneBarrierTrigger = `
CREATE FUNCTION public.acl_t_barrier_phone() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); RETURN NEW; END $f$;
CREATE TRIGGER bbb_acl_t_barrier_phone BEFORE UPDATE OF contact_number ON public.employees FOR EACH ROW
  WHEN (new.contact_number IS DISTINCT FROM old.contact_number) EXECUTE FUNCTION public.acl_t_barrier_phone();`
const schedule11 = (acct, emp, parked) => `
${open('holder', 'arm', 'bar')}
CREATE TEMP TABLE sql11 AS SELECT fx.link_sql(${acct}, ${emp}, fx.adm3(), '{"replace_contact_number":"0900 001 0002"}', '{"contact_number":null}') AS l;
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.call('bar', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', $q$INSERT INTO public.admin_section_restrictions (classification, section_key, restricted_action) VALUES ('acl_hr', 'human-resources', 'write')$q$);
SELECT fx.send('arm', 'a11', (SELECT l FROM sql11));
${parked}
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.exec('bar', 'COMMIT');
SELECT fx.finish('arm', 'a11');`
// 12: the holder's ALLOWED replace (uncommitted) holds K shared; a restriction INSERT in another session waits for it, then commits after the link
const schedule12 = (acct, emp) => `
${open('holder', 'wr')}
CREATE TEMP TABLE sql12 AS SELECT fx.link_sql(${acct}, ${emp}, fx.adm3(), '{"replace_contact_number":"0900 001 0002"}', '{"contact_number":null}') AS l;
SELECT fx.exec('holder', 'BEGIN');
CREATE TEMP TABLE h12 AS SELECT fx.call('holder', (SELECT l FROM sql12)) AS r;
CREATE TEMP TABLE k12 AS SELECT count(*)::int AS n FROM pg_locks k JOIN pg_stat_activity a ON a.pid = k.pid
 WHERE a.application_name = 'acl_holder' AND k.locktype = 'advisory' AND k.granted AND k.mode = 'ShareLock'
   AND ((k.classid::bigint << 32) | k.objid::bigint) = hashtextextended('website_leads_edit_right', 0);
SELECT fx.exec('wr', 'BEGIN');
SELECT fx.send('wr', 'a12', $q$INSERT INTO public.admin_section_restrictions (classification, section_key, restricted_action) VALUES ('acl_hr', 'human-resources', 'write')$q$);
SELECT fx.wait_blocked('wr', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('wr', 'a12');
SELECT fx.exec('wr', 'COMMIT');`
const parked11Fixed = `SELECT fx.wait_blocked('arm', 'holder');
SELECT pg_stat_clear_snapshot();
CREATE TEMP TABLE w11 AS SELECT wait_event_type AS t, wait_event AS e FROM pg_stat_activity WHERE application_name = 'acl_arm';
CREATE TEMP TABLE locks11 AS SELECT count(*)::int AS n FROM pg_locks k JOIN pg_stat_activity a ON a.pid = k.pid
 WHERE a.application_name = 'acl_arm' AND k.granted AND k.locktype IN ('tuple', 'transactionid', 'relation') AND k.relation IN ('public.profiles'::regclass, 'public.employees'::regclass);`
const parked11Control = `SELECT fx.wait_blocked('arm', 'bar');`
// 8: one REPEATABLE READ transaction per call; each is refused before it writes
const rrStep = (step, sql) => `
SELECT fx.exec('rr', 'BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT fx.send('rr', '${step}', ${sql});
SELECT fx.finish('rr', '${step}');
SELECT fx.exec('rr', 'ROLLBACK');`

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    { name: 'SMOKE: the migrations load (the link function as its FINAL definition); both functions are service_role only; the trigger is installed',
      check: `
${assert(`to_regprocedure('public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)') IS NOT NULL AND to_regprocedure('public.delete_pending_account(uuid,uuid,text[],text,timestamptz)') IS NOT NULL`, 'smoke: both functions must exist')}
${assert(`NOT has_function_privilege('authenticated', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE')`, 'smoke: service_role only')}
${assert(`(SELECT prosrc FROM pg_proc WHERE oid = 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)'::regprocedure) LIKE '%self_signup%'`, 'smoke: the link function loaded must be the final definition (the one with the self_signup refusal), not the first')}
${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_employees_one_holder_per_account' AND tgenabled = 'O')`, 'smoke: the one-holder trigger must be enabled')}
${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_admin_section_restrictions_lock_edit_right' AND tgenabled = 'O') AND (SELECT prosrc FROM pg_proc WHERE oid = 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)'::regprocedure) LIKE '%pg_advisory_xact_lock_shared(hashtextextended(''website_leads_edit_right'', 0))%'`, 'smoke: the restriction trigger must be on and the link body must take K')}`,
      expect: 'pass' },

    { name: '1. TWO ADMINS, ONE ACCOUNT: the second link waits on the profile lock holding no employee row, then gets changed/holders; the account sits on one employee',
      check: `
SELECT fx.mkacct(1); SELECT fx.mk(1); SELECT fx.mk(2);
${schedule1(1, 1, 2)}
${assert(`(SELECT r FROM probe_res) = 'ok'`, 'two admins: the waiting link already held an employee row (it did not wait on the profile first)')}
${assert(`(SELECT r::jsonb ->> 'status' FROM h1) = 'ok'`, 'two admins: the first link must succeed')}
${assert(`${out('a1')} = 'ok' AND ${detail('a1')}::jsonb ->> 'status' = 'changed' AND ${detail('a1')}::jsonb ->> 'detail' = 'holders'`, 'two admins: the second link must be told changed/holders')}
${assert(`fx.nholders(1) = 1 AND fx.uid(1) = fx.a(1) AND fx.uid(2) IS NULL AND fx.pstatus(1) = 'active'`, 'two admins: the account must sit on exactly the first employee')}`,
      expect: 'pass' },
    { name: '1. TWO ADMINS CONTROL: trigger off and the old per-table writes (no profile lock first): the account ends on two employees',
      inject: `ALTER TABLE public.employees DISABLE TRIGGER trg_employees_one_holder_per_account;`,
      check: `
SELECT fx.mkacct(2); SELECT fx.mk(3); SELECT fx.mk(4);
${schedule1Old(2, 3, 4)}
${verdict(`fx.nholders(2) = 2`, 'two admins: the account ended on two employees', `fx.nholders(2)::text || ' ' || ${out('a1')}`)}`,
      expectError: 'two admins: the account ended on two employees' },

    { name: '3. OFFBOARD vs LINK: a link moving an active account off an employee being offboarded: exactly one dies 40P01, the survivor commits, no active login on a resigned employee',
      setup: barrierTrigger,
      check: `
SELECT fx.mkacct(3); SELECT fx.mk(5, 3); SELECT fx.mk(6);
${schedule3(3, 5, 6)}
${assert(`(${out('off')} = '40P01')::int + (${out('lnk')} = '40P01')::int = 1`, 'offboard vs link: exactly one session must die with 40P01')}
${assert(`(${out('off')} = 'ok') OR (${out('lnk')} = 'ok')`, 'offboard vs link: the other session must commit')}
${assert(`CASE WHEN ${out('lnk')} = 'ok' THEN ${detail('lnk')}::jsonb ->> 'status' = 'ok' AND fx.uid(6) = fx.a(3) AND fx.uid(5) IS NULL AND fx.estatus(5) = 'on_duty' AND fx.pstatus(3) = 'active'
              ELSE fx.estatus(5) = 'resigned' AND fx.uid(5) = fx.a(3) AND fx.uid(6) IS NULL AND fx.pstatus(3) = 'inactive' END`,
        'offboard vs link: the survivor alone must have committed (moved and active, OR resigned with the login revoked)')}
${assert(`NOT EXISTS (SELECT 1 FROM public.profiles p JOIN public.employees e ON e.user_id = p.id WHERE p.status = 'active' AND e.status = 'resigned')`, 'offboard vs link: an active login must not sit on a resigned employee')}
${assert(`fx.nholders(3) = 1`, 'offboard vs link: the account must have exactly one holder')}`,
      expect: 'pass' },

    { name: '5. HR SAVE vs LINK: an HR-style alias UPDATE of another employee waits in the trigger, then is refused account_already_linked after the link commits',
      check: `
SELECT fx.mkacct(5); SELECT fx.mk(7); SELECT fx.mk(8);
${schedule5(5, 7, 8)}
${assert(`(SELECT r::jsonb ->> 'status' FROM h5) = 'ok'`, 'HR save: the link must succeed')}
${assert(`${out('a5')} = 'P0001' AND ${detail('a5')} LIKE 'account_already_linked%'`, 'HR save: the alias save must be refused account_already_linked')}
${assert(`fx.nholders(5) = 1 AND fx.uid(7) = fx.a(5) AND cardinality((SELECT linked_user_ids FROM public.employees WHERE id = fx.e(8))) = 0`, 'HR save: the account must sit on the linked employee only')}`,
      expect: 'pass' },

    { name: '6. HR SAVE vs HR SAVE, same new address: the second waits on the per-address lock, then the email trigger refuses it; the address is on one employee',
      check: `
SELECT fx.mk(9); SELECT fx.mk(10);
${schedule6(9, 10)}
${assert(`${out('a6')} = '23505' AND ${detail('a6')} LIKE 'Email%'`, 'same address: the second save must be refused by the email trigger')}
${assert(`(SELECT email FROM public.employees WHERE id = fx.e(9)) = 'shared@example.invalid' AND (SELECT email FROM public.employees WHERE id = fx.e(10)) IS NULL`, 'same address: it must sit on the first employee only')}`,
      expect: 'pass' },

    { name: '7. HR SAVE vs LINK, same new address: the link (add_email) waits on the per-address lock, then returns email_conflict and writes nothing',
      check: `
SELECT fx.mkacct(6); SELECT fx.mk(11); SELECT fx.mk(12);
${schedule7(6, 11, 12)}
${assert(`${out('a7')} = 'ok' AND ${detail('a7')}::jsonb ->> 'status' = 'email_conflict'`, 'HR vs link: the link must be told email_conflict')}
${assert(`(SELECT email FROM public.employees WHERE id = fx.e(11)) = 'shared@example.invalid' AND (SELECT email FROM public.employees WHERE id = fx.e(12)) IS NULL AND fx.nholders(6) = 0`, 'HR vs link: the address stays on the HR employee, nothing was linked')}`,
      expect: 'pass' },

    { name: '9. DELETE vs LINK: the delete of a pending login waits on the profile lock while a link of it is in flight, then answers changed; the login is not deleted and stays linked',
      check: `
SELECT fx.mkacct(9); UPDATE public.profiles SET status = 'pending' WHERE id = fx.a(9); INSERT INTO auth.users (id, email) VALUES (fx.a(9), 'acl9@example.invalid'); SELECT fx.mk(15);
${schedule9(9, 15)}
${assert(`(SELECT r::jsonb ->> 'status' FROM h9) = 'ok'`, 'delete vs link: the link must succeed')}
${assert(`${out('a9')} = 'ok' AND ${detail('a9')}::jsonb ->> 'status' = 'changed'`, 'delete vs link: the delete must be told changed')}
${assert(`EXISTS (SELECT 1 FROM auth.users WHERE id = fx.a(9))`, 'delete vs link: the login must not be deleted')}
${assert(`fx.nholders(9) = 1 AND fx.uid(15) = fx.a(9) AND fx.pstatus(9) = 'active'`, 'delete vs link: the login must stay linked and active')}`,
      expect: 'pass' },

    { name: '10. HR RESTRICTION vs REPLACE: a write restriction on human-resources committed while the replace waits for the employee row is honoured: forbidden/contact_number, the number is unchanged, nothing linked',
      inject: `ALTER TABLE public.admin_section_restrictions DISABLE TRIGGER trg_admin_section_restrictions_lock_edit_right;`,
      check: `
SELECT fx.mkacct(10); SELECT fx.mk(16);
${schedule10(10, 16)}
${assert(`${out('a10')} = 'ok' AND ${detail('a10')}::jsonb ->> 'status' = 'forbidden' AND ${detail('a10')}::jsonb ->> 'detail' = 'contact_number'`, 'restriction vs replace: the replace must be refused forbidden/contact_number')}
${assert(`(SELECT contact_number FROM public.employees WHERE id = fx.e(16)) IS NULL AND fx.nholders(10) = 0 AND fx.pstatus(10) = 'active'`, 'restriction vs replace: the number must be unchanged and nothing linked')}`,
      expect: 'pass' },

    { name: '11. HR RESTRICTION PENDING vs REPLACE: the replace waits on K for the uncommitted write restriction, then is refused forbidden/contact_number; the number is unchanged and the write was never reached',
      setup: phoneBarrierTrigger,
      check: `
SELECT fx.mkacct(11); SELECT fx.mk(17);
${schedule11(11, 17, parked11Fixed)}
${assert(`(SELECT t FROM w11) = 'Lock' AND (SELECT e FROM w11) = 'advisory'`, 'pending restriction vs replace: the replace must be seen waiting on the advisory key K')}
${assert(`(SELECT n FROM locks11) = 0`, 'pending restriction vs replace: the waiting replace already held a profile or employee lock (it did not wait on K first)')}
${assert(`${out('a11')} = 'ok' AND ${detail('a11')}::jsonb ->> 'status' = 'forbidden' AND ${detail('a11')}::jsonb ->> 'detail' = 'contact_number'`, 'pending restriction vs replace: the replace must be refused forbidden/contact_number')}
${assert(`(SELECT contact_number FROM public.employees WHERE id = fx.e(17)) IS NULL AND fx.nholders(11) = 0 AND fx.pstatus(11) = 'active'`, 'pending restriction vs replace: the number must be unchanged and nothing linked')}
${assert(`EXISTS (SELECT 1 FROM public.admin_section_restrictions WHERE classification = 'acl_hr' AND section_key = 'human-resources' AND restricted_action = 'write')`, 'pending restriction vs replace: the restriction must have committed')}`,
      expect: 'pass' },
    { name: '11. HR RESTRICTION PENDING vs REPLACE CONTROL: the pre-fix body takes no K: it is not blocked, the restriction commits before the number UPDATE, and the number is written after the revocation',
      setup: phoneBarrierTrigger,
      inject: LINK_PREFIX_FN,
      check: `
SELECT fx.mkacct(12); SELECT fx.mk(18);
${schedule11(12, 18, parked11Control)}
${verdict(`(SELECT contact_number FROM public.employees WHERE id = fx.e(18)) = '0900 001 0002' AND EXISTS (SELECT 1 FROM public.admin_section_restrictions WHERE classification = 'acl_hr' AND restricted_action = 'write')`,
  'replace: the number was written after a write restriction on human-resources committed', `COALESCE((SELECT contact_number FROM public.employees WHERE id = fx.e(18)), 'null') || ' ' || ${out('a11')}`)}`,
      expectError: 'replace: the number was written after a write restriction on human-resources committed' },

    { name: '12. REPLACE PENDING vs HR RESTRICTION: an allowed replace holds K shared to its commit; a restriction INSERT waits for it, then commits; the number is the replaced one',
      check: `
SELECT fx.mkacct(13); SELECT fx.mk(19);
${schedule12(13, 19)}
${assert(`(SELECT r::jsonb ->> 'status' FROM h12) = 'ok'`, 'replace vs pending restriction: the allowed replace must succeed')}
${assert(`(SELECT n FROM k12) = 1`, 'replace vs pending restriction: the uncommitted replace must hold K (ShareLock)')}
${assert(`${out('a12')} = 'ok'`, 'replace vs pending restriction: the waiting restriction write must go through after the link commits')}
${assert(`(SELECT contact_number FROM public.employees WHERE id = fx.e(19)) = '0900 001 0002' AND fx.uid(19) = fx.a(13) AND fx.nholders(13) = 1`, 'replace vs pending restriction: the number must be the replaced one and the account linked')}
${assert(`EXISTS (SELECT 1 FROM public.admin_section_restrictions WHERE classification = 'acl_hr' AND section_key = 'human-resources' AND restricted_action = 'write')`, 'replace vs pending restriction: the restriction must be on file')}`,
      expect: 'pass' },

    { name: '8. ISOLATION: a REPEATABLE READ alias save, new-email save, link and delete are each refused and write nothing',
      check: `
SELECT fx.mkacct(7); SELECT fx.mk(13); SELECT fx.mkacct(8); SELECT fx.mk(14);
${open('rr')}
${rrStep('rr_trg', 'fx.hr_alias_sql(7, 13)')}
${rrStep('rr_email', "fx.hr_email_sql(13, 'rr@example.invalid')")}
${rrStep('rr_link', 'fx.link_sql(8, 14)')}
${rrStep('rr_del', 'fx.del_sql(8)')}
${assert(`${out('rr_trg')} = 'P0001' AND ${detail('rr_trg')} LIKE 'account_isolation%'`, 'isolation: the one-holder trigger must refuse a REPEATABLE READ alias save')}
${assert(`${out('rr_email')} = 'P0001' AND ${detail('rr_email')} LIKE 'email_isolation%'`, 'isolation: the email trigger must refuse a REPEATABLE READ save of a new address')}
${assert(`${out('rr_link')} = 'P0001' AND ${detail('rr_link')} = 'link_isolation'`, 'isolation: link_account_to_employee must refuse a REPEATABLE READ call')}
${assert(`${out('rr_del')} = 'P0001' AND ${detail('rr_del')} = 'delete_isolation'`, 'isolation: delete_pending_account must refuse a REPEATABLE READ call')}
${assert(`fx.nholders(7) = 0 AND fx.nholders(8) = 0 AND EXISTS (SELECT 1 FROM public.profiles WHERE id = fx.a(8)) AND (SELECT email FROM public.employees WHERE id = fx.e(13)) IS NULL`, 'isolation: nothing was written')}`,
      expect: 'pass' },
  ],
}
