// scripts/sql-arms/20270120120200-accessibility-address-check-concurrency.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// F6 address check (supabase/migrations/20270120120200_accessibility_address_check.sql, plan Task 7b + Rev 4 F3/F7): the TWO- AND THREE-SESSION proofs of the submit RPC and the
// supervisor / HR decision writers. The single-session behaviour is proved in supabase/tests/accessibility_address_check.test.sql; this file proves what only overlapping
// transactions can show: who waits for whom, who wins, what is left behind, and that the documented lock order really cannot deadlock.
//
// WORLD. A minimal copy of what the migration touches (auth.users / auth.uid(), profiles, detachments, detachment_supervisors, employees, accessibility_reports with its old
// submitted_by foreign key, the city option list with the statement trigger that takes the SHARED option_list advisory lock, a canon trigger, notifications, registry, audit_log).
// The payload is the REAL migration file (every function under test is the shipped text). Stand-ins, named so nobody mistakes them for production bodies:
//   * fx.rename_lock / fx.rename_apply  = option_list_rename: the EXCLUSIVE option_list advisory lock (_option_list_lock) then the rewrite of employees.city / accessibility_reports.city
//     and the option label + alias;
//   * the import = the statement of _reseed_employees_run (20270117110500 :376-378: matched employees `ORDER BY e.id FOR NO KEY UPDATE`), later its UPDATE that sets religion (:883-890,
//     which fires the employees statement trigger = shared option_list advisory lock). It is a plain statement / cursor here, so a session can stop between two row locks.
// Every session is a dblink connection of the arm's own psql session; every wait is "until blocked" or "until finished", bounded, and a race that did not happen fails the arm.
//
// ARMS (CONTROL = one line of the shipped text broken; it must FAIL the arm):
//   1   submit first vs flag      the flag waits for the submit's row lock, then answers wrong_status (its check was superseded); no case, address = the submit's
//   2   flag first vs submit      the submit waits, then sees the open case: address unchanged, report snapshot = the locked address, check 'case_open'
//       2 CONTROL                 flag without the employee row lock -> the submit does not wait and changes the address under the case
//   3a  HR rule first vs submit   the submit waits, then files a normal 'waiting' check from the HR-confirmed address (case ruled)
//   3b  submit first vs HR rule   the rule waits; the submit saw the OPEN case (check 'case_open', address untouched); the rule then rules
//   4a  unflag first vs rule      the rule waits, answers wrong_status (case withdrawn)         4b  rule first vs unflag -> unflag answers wrong_status (case ruled)
//   5   held employees row (the import stand-in) -> flag fails 55P03 after its 5 s lock_timeout, nothing written, no advisory lock left behind
//   6b  rename (exclusive advisory) queued behind an in-flight submit, both complete in order
//   6c  rename holds the lock and then rewrites the guard's row WHILE a submit is waiting: the submit waits at the ADVISORY lock holding no row -> no deadlock (the F6 lock-order fix)
//   6d  same with a flag: it reads the renamed city through the alias and still restores
//   7   two submits of one guard -> seq order = lock order, exactly one 'waiting'
//   8   (F7) THREE sessions, the real import lock sequence: a flag holds the shared advisory lock and waits for the guard's row (held by the import), an exclusive rename queues for the
//       advisory lock, then the import's religion UPDATE asks for the shared lock behind the queued exclusive request: pass = no deadlock, all three complete (or F6's flag alone fails
//       55P03 with no partial write). The observed outcome is printed as a NOTICE.
//   9a  an unassignment in flight (uncommitted DELETE of the actor's detachment_supervisors row) vs a flag -> the flag waits on the FOR SHARE, then refuses not_in_scope
//   9b  flag first -> the unassignment waits, the flag commits in scope        9 CONTROL: without the assignment lock the flag does not wait and flags for an actor that is no longer assigned
//   10a login reassignment in flight (the actor's login moved to another employee) vs a flag -> the flag waits on the holder row, then refuses not_in_scope     10b flag first -> in scope
//   F3a the import (cursor: locks the SUPERVISOR's own row 101 first, the guard row 111 second) vs a flag whose actor's employee id < the guard's: no deadlock, both complete
//       F3a CONTROL: the guard row locked first (the R3-g order) deadlocks against the import
//   B3  (R2-B3) a supervisor files THEIR OWN update (employee row, then the report trigger's profile UPDATE) while deciding on another guard's (profile FOR SHARE, then employee rows): no deadlock
//       B3 CONTROL: the submit without the profile pre-lock (employee row first) deadlocks against the decision
//   F3b two peer supervisors flag each other's updates, a third session holds the row both need first: no deadlock, both complete, in lock order
//       F3b CONTROL: the guard row locked first deadlocks the peers
//   R1  (#3153) HR reclassifies the guard with the guard's login selected (reclassify_employee: profiles before the employee row) while the guard files through the real submit RPC
//       (profile, then employee row): no deadlock, both complete. The reclassify is parked after its first locks (history table held), the submit queues, then the park is released.
//       R1 CONTROL: reclassify_employee/9 as shipped before the fix (20270110100100: employee row FOR UPDATE first, login profile FOR UPDATE last) deadlocks against the submit
import fs from 'node:fs'
// Local copies of lib/kit.mjs's `id` and `assert` (same text): importing kit.mjs alone would pull in its `slice` file read,
// which this spec never calls, and the per-spec cache trace refuses a module read that does not run at import.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
// a message with an apostrophe must not end the SQL string of the RAISE
const assert = (cond, msg) =>
  `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replace(/'/g, "''")}'; END IF; END $t$;`

const MIG = fs.readFileSync('supabase/migrations/20270120120200_accessibility_address_check.sql', 'utf8')
// R4-B2: the submit RPC the arms exercise is the one of the LATER file (16 arguments, three DEFAULT NULL; it drops the 13-argument one this file creates), so the payload is both files
// in order; the arms call it with the 13 positional arguments the live app sends, which also proves that call still resolves.
const MIG2 = fs.readFileSync('supabase/migrations/20270122085000_accessibility_submit_expected_address.sql', 'utf8')

// The migration's sql-language list functions read the F5 renewal tables, which this fixture does not model; their bodies are never run here.
const wrap = (sql, later = MIG2) => `SET check_function_bodies = off;\n${sql}\n${later}\nRESET check_function_bodies;`

// A control mutates ONE function of the migration and must hit exactly `hits` times, or it could silently equal the shipped text.
function inFn(sql, name, from, to, hits, what, endMark = '\n$fn$;') {
  const head = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  if (head < 0) throw new Error(`control "${what}": function ${name} not found`)
  const end = sql.indexOf(endMark, head)
  if (end < 0) throw new Error(`control "${what}": end of ${name} not found`)
  const body = sql.slice(head, end)
  const n = body.split(from).length - 1
  if (n !== hits) throw new Error(`control "${what}": expected ${hits} match(es) of ${JSON.stringify(from)} in ${name}, got ${n}`)
  return sql.slice(0, head) + body.split(from).join(to) + sql.slice(end)
}
const noGuardRowLock = inFn(MIG, '_aac_lock_for_decision', 'PERFORM 1 FROM public.employees e WHERE e.id = v_id FOR NO KEY UPDATE;', 'PERFORM 1 FROM public.employees e WHERE e.id = v_id;', 1, 'guard row lock')
const noAssignmentLock = inFn(MIG, '_aac_lock_for_decision', 'PERFORM 1 FROM public.detachment_supervisors ds WHERE ds.detachment_id = v_det ORDER BY ds.id FOR SHARE;', 'NULL;', 1, 'assignment lock')
// R2-B3 control: the submit RPC without the linked-profile pre-lock takes the employee row first, as before the fix
const submitRowFirst = inFn(MIG2, 'submit_accessibility_report', 'PERFORM 1 FROM public.profiles pr WHERE pr.id = ANY (v_pids) ORDER BY pr.id FOR NO KEY UPDATE;', 'NULL;', 1, 'submit profile pre-lock', '\n$$;')
const guardFirst = inFn(MIG, '_aac_lock_for_decision', 'array_agg(x.id ORDER BY x.id)', 'array_agg(x.id ORDER BY (x.id <> p_guard), x.id)', 2, 'guard-first order')

// #3153: reclassify_employee/9 as shipped before the fix (employee row, then the login profile) and as fixed (profiles first); the arm below runs the submit RPC against each
const RECLASS_OLD = fs.readFileSync('supabase/migrations/20270110100100_reclassify_employee_active_gate_opt_out.sql', 'utf8')
const RECLASS_FIXED = fs.readFileSync('supabase/migrations/20270124130000_reclassify_employee_profiles_lock_first.sql', 'utf8')
const OPROLES = (() => {
  const t = fs.readFileSync('supabase/migrations/20261112100000_reclassify_employee_atomic.sql', 'utf8')
  const a = t.indexOf('CREATE OR REPLACE FUNCTION public.operational_roles_for_employee_type(')
  const b = t.indexOf('\n$$;', a)
  if (a < 0 || b < 0) throw new Error('operational_roles_for_employee_type not found')
  return t.slice(a, b + 4)
})()

// ---- the world -------------------------------------------------------------------------------------------------------------------------------------------------
const U = { G: 1, G2: 2, S1: 3, S2: 4, HR: 5 }                 // logins
const E = { S1: 101, S2: 102, OTH: 105, G: 111, G2: 112 }       // employees: the supervisors' ids are LOWER than the guards' (F3)
const D1 = 501, D2 = 502
const u = (k) => id(U[k])
const e = (k) => id(E[k])

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
INSERT INTO auth.users VALUES ${Object.values(U).map((n) => `('${id(n)}')`).join(', ')};

CREATE TABLE public.profiles (id uuid PRIMARY KEY, email text, full_name text, status text NOT NULL DEFAULT 'active', roles text[] NOT NULL DEFAULT '{}', last_accessibility_at timestamptz);
INSERT INTO public.profiles (id, email, full_name, roles) VALUES
  ('${u('G')}', 'g1@example.test', 'Guard One', '{}'), ('${u('G2')}', 'g2@example.test', 'Guard Two', '{}'),
  ('${u('S1')}', 's1@example.test', 'Sup One', ARRAY['supervisor']), ('${u('S2')}', 's2@example.test', 'Sup Two', ARRAY['supervisor']),
  ('${u('HR')}', 'hr@example.test', 'HR One', ARRAY['admin']);
-- the production helper (admin tier = admin / super_admin / department_manager), reduced to its meaning
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = ''
  AS $$ SELECT COALESCE(p_roles && ARRAY['admin','super_admin','department_manager'], false) $$;

CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL);
INSERT INTO public.detachments VALUES ('${id(D1)}', 'race D1'), ('${id(D2)}', 'race D2');
CREATE TABLE public.employees (
  id uuid PRIMARY KEY, full_name text, first_name text, last_name text, guard_code text, status text NOT NULL DEFAULT 'on_duty', province text,
  detachment_id uuid REFERENCES public.detachments(id), user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}',
  contact_number text, civil_status text, street text, barangay text, city text, religion text,
  latitude float8, longitude float8, geocode_precision text, geocoded_at timestamptz,
  mode_of_transportation text, travel_time_to_detachment text, travel_time_home text, children_visit_frequency text, spouse_visit_frequency text);
INSERT INTO public.employees (id, full_name, guard_code, detachment_id, user_id, contact_number, civil_status, street, barangay, city,
                              mode_of_transportation, travel_time_to_detachment, travel_time_home) VALUES
  ('${e('S1')}', 'Sup, One', 'S-1', '${id(D1)}', '${u('S1')}', '0917', 'single', 'S1 St', 'Brgy 1', 'Old City', 'Jeep', '30 min', '30 min'),
  ('${e('S2')}', 'Sup, Two', 'S-2', '${id(D1)}', '${u('S2')}', '0917', 'single', 'S2 St', 'Brgy 1', 'Old City', 'Jeep', '30 min', '30 min'),
  ('${e('OTH')}', 'Other, Emp', 'O-1', '${id(D2)}', NULL, '0917', 'single', 'O St', 'Brgy 1', 'Old City', 'Jeep', '30 min', '30 min'),
  ('${e('G')}', 'Guard, One', 'G-1', '${id(D1)}', '${u('G')}', '0917', 'single', 'Old St', 'Brgy 1', 'Old City', 'Jeep', '30 min', '30 min'),
  ('${e('G2')}', 'Guard, Two', 'G-2', '${id(D1)}', '${u('G2')}', '0917', 'single', NULL, NULL, NULL, 'Jeep', '30 min', '30 min');   -- G2 never gave an address
CREATE TABLE public.detachment_supervisors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL REFERENCES public.detachments(id), employee_id uuid NOT NULL REFERENCES public.employees(id));
INSERT INTO public.detachment_supervisors (detachment_id, employee_id) VALUES ('${id(D1)}', '${e('S1')}'), ('${id(D1)}', '${e('S2')}');

-- accessibility_reports as before the migration: submitted_by NOT NULL, ON DELETE CASCADE, the old self-insert policy and grant
CREATE TABLE public.accessibility_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by uuid NOT NULL, submitted_at timestamptz NOT NULL DEFAULT now(),
  contact_number text, civil_status text, address_line_1 text, address_line_2 text, city text, mode_of_transportation text,
  travel_time_to_detachment text, travel_time_home text, children_visit_frequency text, spouse_visit_frequency text, had_changes boolean, changed_fields text[]);
ALTER TABLE public.accessibility_reports ADD CONSTRAINT accessibility_reports_submitted_by_fkey FOREIGN KEY (submitted_by) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE public.accessibility_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY "accessibility_reports: self insert" ON public.accessibility_reports FOR INSERT TO authenticated WITH CHECK (submitted_by = auth.uid());
GRANT SELECT, INSERT ON public.accessibility_reports TO authenticated;
-- the report INSERT's trigger (20260723140000, bump_last_accessibility): it UPDATEs the linked login profiles after the employee row is held (R2-B3)
CREATE FUNCTION public.bump_last_accessibility() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_ids uuid[];
BEGIN
  SELECT array_remove(array_prepend(e.user_id, COALESCE(e.linked_user_ids, '{}')), NULL) INTO v_ids FROM public.employees e WHERE e.id = NEW.employee_id;
  IF v_ids IS NULL OR COALESCE(array_length(v_ids, 1), 0) = 0 THEN v_ids := ARRAY[NEW.submitted_by]; END IF;
  UPDATE public.profiles p SET last_accessibility_at = NEW.submitted_at WHERE p.id = ANY (v_ids) AND (p.last_accessibility_at IS NULL OR p.last_accessibility_at < NEW.submitted_at);
  RETURN NEW;
END $$;
CREATE TRIGGER trg_bump_last_accessibility AFTER INSERT ON public.accessibility_reports FOR EACH ROW EXECUTE FUNCTION public.bump_last_accessibility();
CREATE TABLE public.accessibility_form_settings (id boolean PRIMARY KEY DEFAULT true, settings jsonb);   -- empty: the built-in form rules apply

-- the city option list, the statement trigger (shared advisory lock, 20261006160000 :711-719, :1047-1052) and a canon trigger (city -> its listed label)
CREATE FUNCTION public._option_clean_text(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT btrim(regexp_replace(COALESCE(p, ''), '\\s+', ' ', 'g')) $$;
CREATE TABLE public.option_list_values (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), list_key text NOT NULL, label text NOT NULL);
CREATE TABLE public.option_list_aliases (list_key text NOT NULL, alias_norm text NOT NULL, option_id uuid NOT NULL, PRIMARY KEY (list_key, alias_norm));
INSERT INTO public.option_list_values (list_key, label) VALUES ('city', 'Old City'), ('city', 'Rizal City');
CREATE FUNCTION public._option_list_stmt_lock() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(hashtext('option_list')); RETURN NULL; END $$;
CREATE TRIGGER option_list_lock_employees BEFORE INSERT OR UPDATE OF city, religion ON public.employees FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE TRIGGER option_list_lock_accessibility BEFORE INSERT OR UPDATE OF city ON public.accessibility_reports FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();

CREATE TABLE public.notifications (id bigserial PRIMARY KEY, recipient_id uuid NOT NULL REFERENCES auth.users(id), kind text NOT NULL, payload jsonb, related_request_id uuid);
CREATE TABLE public.supervisor_notifications (id bigserial PRIMARY KEY, recipient_user_id uuid NOT NULL, kind text NOT NULL, priority text, detachment_id uuid, title text NOT NULL, body text NOT NULL, payload jsonb);
CREATE TABLE public.audit_log (id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), actor_id uuid, actor_email text, actor_role text, action text, resource_type text,
  resource_id text, ip text, user_agent text, metadata jsonb);
CREATE TABLE public.notification_registry (source text NOT NULL, key text NOT NULL, label text NOT NULL, description text NOT NULL DEFAULT '', topic text NOT NULL,
  severity text NOT NULL, action_required boolean NOT NULL DEFAULT false, enabled boolean NOT NULL DEFAULT true, channels text[] NOT NULL DEFAULT '{in_app}',
  mandatory boolean NOT NULL DEFAULT true, audience jsonb NOT NULL DEFAULT '[]', added_on date, route_via_registry boolean NOT NULL DEFAULT false, PRIMARY KEY (source, key));

-- ---- the harness: dblink sessions (fx_<name>), ids, results, observations ---------------------------------------------------------------------------------------
CREATE SCHEMA fx;
CREATE TABLE fx.ids (label text PRIMARY KEY, id uuid);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text, detail text, ms numeric);
CREATE TABLE fx.blk (step text PRIMARY KEY, blocked boolean);
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz);
CREATE TABLE fx.note (k text PRIMARY KEY, v text);

CREATE FUNCTION fx.conn(p_name text, p_user uuid DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM dblink_connect(p_name, format('dbname=%s user=postgres password=throwaway application_name=fx_%s options=-cstatement_timeout=60000', current_database(), p_name));
  IF p_user IS NOT NULL THEN
    PERFORM dblink_exec(p_name, format('SET request.jwt.claims = %L', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text));
  END IF;
END $f$;
CREATE FUNCTION fx.exec(p_name text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$ BEGIN PERFORM dblink_exec(p_name, p_sql); END $f$;
-- send a statement asynchronously
CREATE FUNCTION fx.send(p_name text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_name, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
-- Wait until the session is blocked behind another one (bounded). p_lenient: a session that finishes without ever blocking is recorded (blocked = false) and is NOT an error
-- (the CONTROL arms: the broken function does not wait). A strict wait that never blocks means the race did not happen.
CREATE FUNCTION fx.wait_blocked(p_name text, p_step text, p_lenient boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'fx_' || p_name AND cardinality(pg_blocking_pids(a.pid)) > 0) THEN
      INSERT INTO fx.blk VALUES (p_step, true); RETURN;
    END IF;
    IF p_lenient AND dblink_is_busy(p_name) = 0 THEN INSERT INTO fx.blk VALUES (p_step, false); RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked', p_step;
END $f$;
-- Wait for the statement to finish (bounded) and record its outcome: 'ok' + the result text, or SQLSTATE + message.
CREATE FUNCTION fx.finish(p_name text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..800 LOOP
    EXIT WHEN dblink_is_busy(p_name) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_name) <> 0 THEN RAISE EXCEPTION 'race setup: % never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_name) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_name) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- option_list_rename stand-ins: _option_list_lock (EXCLUSIVE advisory), then the rewrite of the rows and the option
CREATE FUNCTION fx.rename_lock() RETURNS void LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('option_list')); END $f$;
CREATE FUNCTION fx.rename_apply(p_old text, p_new text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  UPDATE public.option_list_values SET label = p_new WHERE list_key = 'city' AND lower(label) = lower(p_old);
  INSERT INTO public.option_list_aliases (list_key, alias_norm, option_id) SELECT 'city', lower(p_old), v.id FROM public.option_list_values v WHERE v.list_key = 'city' AND v.label = p_new;
  UPDATE public.employees SET city = p_new WHERE city = p_old;
  UPDATE public.accessibility_reports SET city = p_new WHERE city = p_old;
END $f$;

CREATE FUNCTION fx.rename_city(p_old text, p_new text) RETURNS void LANGUAGE plpgsql AS $f$ BEGIN PERFORM fx.rename_lock(); PERFORM fx.rename_apply(p_old, p_new); END $f$;

-- the observed state, as one fingerprint: nothing may differ after a refused or timed-out call
CREATE FUNCTION fx.fp(p_emp uuid) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN RETURN (SELECT concat_ws('|',
    (SELECT count(*) FROM public.accessibility_address_cases), (SELECT count(*) FROM public.accessibility_address_check_events),
    (SELECT count(*) FROM public.audit_log), (SELECT count(*) FROM public.notifications), (SELECT count(*) FROM public.supervisor_notifications),
    (SELECT count(*) FROM public.accessibility_address_confirmed), (SELECT count(*) FROM public.accessibility_reports),
    (SELECT string_agg(c.status || ':' || c.decision_version, ',' ORDER BY c.seq) FROM public.accessibility_address_checks c WHERE c.employee_id = p_emp),
    (SELECT coalesce(street, '-') || '/' || coalesce(barangay, '-') || '/' || coalesce(city, '-') FROM public.employees WHERE id = p_emp))); END $f$;
`

// ---- per-arm preparation (after the migration is applied) ----------------------------------------------------------------------------------------------------------
// the city canon trigger of the real world (a written city becomes its listed label, through the alias), then the go-live switch
const prep = `
CREATE FUNCTION public._option_list_canon_employees() RETURNS trigger LANGUAGE plpgsql
  AS $$ BEGIN NEW.city := COALESCE(public._aac_city_canon(NEW.city), NEW.city); RETURN NEW; END $$;
CREATE TRIGGER option_list_canon_employees BEFORE INSERT OR UPDATE OF city ON public.employees FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_employees();
CREATE FUNCTION public._option_list_canon_accessibility() RETURNS trigger LANGUAGE plpgsql
  AS $$ BEGIN NEW.city := COALESCE(public._aac_city_canon(NEW.city), NEW.city); RETURN NEW; END $$;
CREATE TRIGGER option_list_canon_accessibility BEFORE INSERT OR UPDATE OF city ON public.accessibility_reports FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_accessibility();
UPDATE public.accessibility_address_check_settings SET live_since = now() - interval '1 day';`

const q = (s) => `$q$${s}$q$`
const lit = (s) => `'${s}'`

// the guard files an update through the REAL submit RPC (claims = the guard's login); the SQL text, for a dblink session or this one
const SUBMIT = (emp, street, brgy, city) => `SELECT public.submit_accessibility_report(${lit(e(emp))}, '0917', 'single', ${street === null ? 'NULL' : lit(street)}, ${brgy === null ? 'NULL' : lit(brgy)}, ${city === null ? 'NULL' : lit(city)}, 'Jeep', '30 min', '30 min', '', '', true, ARRAY['address_line_1','address_line_2','city'])::text`
const asUser = (user) => `SELECT set_config('request.jwt.claims', ${lit(JSON.stringify({ sub: u(user), role: 'authenticated' }))}, false);`
const seedSubmit = (user, emp, street, brgy, city, label) => `${asUser(user)} ${SUBMIT(emp, street, brgy, city)};
INSERT INTO fx.ids SELECT ${lit(label)}, report_id FROM public.accessibility_address_checks WHERE employee_id = ${lit(e(emp))} ORDER BY seq DESC LIMIT 1;`
const idOf = (label) => `(SELECT id FROM fx.ids WHERE label = ${lit(label)})`
const ver = (label) => `(SELECT decision_version FROM public.accessibility_address_checks WHERE report_id = ${idOf(label)})`

// decision calls (text SQL for a dblink session)
const FLAG = (label, actor) => `SELECT public.accessibility_address_flag(${idOf(label)}, ${ver(label)}, ${lit(u(actor))}, 'wrong_address', 'knows_area', NULL)::text`
const CASE_OPEN = (label, emp) => `INSERT INTO fx.ids SELECT ${lit(label)}, id FROM public.accessibility_address_cases WHERE employee_id = ${lit(e(emp))} AND status = 'open';`
const UNFLAG = (caseLabel, checkLabel, actor) => `SELECT public.accessibility_address_unflag(${idOf(caseLabel)}, ${ver(checkLabel)}, ${lit(u(actor))}, 'knows_area')::text`
const cur = (emp) => `(SELECT street FROM public.employees WHERE id = ${lit(e(emp))}), (SELECT barangay FROM public.employees WHERE id = ${lit(e(emp))}), (SELECT city FROM public.employees WHERE id = ${lit(e(emp))})`
const RULE = (caseLabel, emp, ruling) => `SELECT public.accessibility_address_rule(${idOf(caseLabel)}, ${lit(u('HR'))}, ${lit(ruling)}, ${cur(emp)}, NULL, NULL, NULL)::text`

// session helpers (SQL text for the arm's own psql session)
const conn = (name, user) => `SELECT fx.conn('${name}'${user ? `, ${lit(u(user))}` : ''});`
const begin = (name) => `SELECT fx.exec('${name}', 'BEGIN');`
const commit = (name) => `SELECT fx.exec('${name}', 'COMMIT');`
const send = (name, step, sql) => `SELECT fx.send('${name}', '${step}', ${q(sql)});`
const fin = (name, step) => `SELECT fx.finish('${name}', '${step}');`
const wait = (name, step, lenient = false) => `SELECT fx.wait_blocked('${name}', '${step}', ${lenient});`
const hold = (name, step, sql) => `${begin(name)} ${send(name, step, sql)} ${fin(name, step)}`      // run inside an open transaction, left open

// observations
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const code = (step) => `(SELECT detail::jsonb ->> 'code' FROM fx.out WHERE step = '${step}')`
const field = (step, k) => `(SELECT detail::jsonb ->> '${k}' FROM fx.out WHERE step = '${step}')`
const addr = (emp) => `(SELECT coalesce(street, '-') || '/' || coalesce(barangay, '-') || '/' || coalesce(city, '-') FROM public.employees WHERE id = ${lit(e(emp))})`
const nOpen = (emp) => `(SELECT count(*) FROM public.accessibility_address_cases WHERE employee_id = ${lit(e(emp))} AND status = 'open')`
const nWaiting = (emp) => `(SELECT count(*) FROM public.accessibility_address_checks WHERE employee_id = ${lit(e(emp))} AND status = 'waiting')`
const chk = (label, col = 'status') => `(SELECT ${col}::text FROM public.accessibility_address_checks WHERE report_id = ${idOf(label)})`
const caseCol = (emp, col) => `(SELECT ${col}::text FROM public.accessibility_address_cases WHERE employee_id = ${lit(e(emp))} ORDER BY opened_at DESC LIMIT 1)`
const conf = (emp) => `(SELECT coalesce((SELECT source || '/' || coalesce(street, '-') FROM public.accessibility_address_confirmed WHERE employee_id = ${lit(e(emp))}), 'none'))`
const reportCol = (label, col) => `(SELECT ${col}::text FROM public.accessibility_reports WHERE id = ${idOf(label)})`
const blocked = (step) => `(SELECT blocked FROM fx.blk WHERE step = '${step}')`
const noDeadlock = (...steps) => assert(`NOT EXISTS (SELECT 1 FROM fx.out WHERE outcome = '40P01')`, `${steps.join(' ')}: a transaction was killed as a deadlock victim (40P01)`)
const noteAll = (label) => `DO $n$ BEGIN RAISE NOTICE '${label}: %', (SELECT string_agg(o.step || '=' || o.outcome || ' after ' || o.ms || ' ms' || CASE WHEN b.blocked THEN ' (was blocked)' ELSE '' END, '; ' ORDER BY o.step) FROM fx.out o LEFT JOIN fx.blk b USING (step)); END $n$;`

// ---- ARM 1: submit first vs flag -----------------------------------------------------------------------------------------------------------------------------------
const arm1 = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
${conn('s', 'G')} ${conn('f')}
${hold('s', 'sub2', SUBMIT('G', 'Newer St', 'Brgy 1', 'Old City'))}
${send('f', 'flag', FLAG('c1', 'S1'))} ${wait('f', 'flag')}
${commit('s')} ${fin('f', 'flag')}
INSERT INTO fx.ids SELECT 'c2', report_id FROM public.accessibility_address_checks WHERE employee_id = ${lit(e('G'))} ORDER BY seq DESC LIMIT 1;`
const arm1Check = `${assert(`${code('flag')} = 'wrong_status'`, 'arm 1: the flag of the first update must be refused (its check was superseded by the submit it waited for)')}
${assert(`${addr('G')} = 'Newer St/Brgy 1/Old City'`, 'arm 1: the employee address is the submit\'s')}
${assert(`${nOpen('G')} = 0 AND (SELECT count(*) FROM public.accessibility_address_cases) = 0`, 'arm 1: no case is opened')}
${assert(`${chk('c1')} = 'superseded' AND ${chk('c2')} = 'waiting' AND ${nWaiting('G')} = 1`, 'arm 1: the first check is superseded, the second is the one waiting')}
${assert(`${conf('G')} = 'none'`, 'arm 1: nothing is confirmed')}
${assert(`${reportCol('c2', 'address_line_1')} = 'Newer St'`, 'arm 1: the report snapshot is the submitted address')}
${assert(`(SELECT count(*) FROM public.accessibility_address_check_events WHERE event IN ('flagged', 'reflagged')) = 0`, 'arm 1: no flag event')}`

// ---- ARM 2: flag first vs submit (G2 never gave an address: the flag is 'disputed' and does NOT write the employee row, so only the row lock protects the guard) ----------------
const arm2 = `${prep}
${seedSubmit('G2', 'G2', 'New St', 'Brgy 1', 'Old City', 'c1')}
${conn('s', 'G2')} ${conn('f')}
${hold('f', 'flag', FLAG('c1', 'S1'))}
${send('s', 'sub2', SUBMIT('G2', 'Newer St', 'Brgy 1', 'Old City'))} ${wait('s', 'sub2', true)}
${commit('f')} ${fin('s', 'sub2')}
INSERT INTO fx.ids SELECT 'c2', report_id FROM public.accessibility_address_checks WHERE employee_id = ${lit(e('G2'))} ORDER BY seq DESC LIMIT 1;`
const arm2Check = `${assert(`${code('flag')} = 'ok' AND ${field('flag', 'restore_outcome')} = 'disputed'`, 'arm 2: the flag opens a disputed case')}
${assert(`${nOpen('G2')} = 1`, 'arm 2: exactly one open case')}
${assert(`${chk('c1')} = 'flagged' AND ${chk('c2')} = 'case_open'`, 'arm 2: the submit must see the open case: its check is case_open and the flagged check stays flagged')}
${assert(`${addr('G2')} = 'New St/Brgy 1/Old City'`, 'arm 2: the address under a case stays as the flag left it')}
${assert(`${reportCol('c2', 'address_line_1')} = 'New St'`, 'arm 2: the report snapshot is the locked address, not the posted one')}
${assert(`${nWaiting('G2')} = 0 AND ${conf('G2')} = 'none'`, 'arm 2: nothing waiting, nothing confirmed')}
${assert(`${out('sub2')} = 'ok'`, 'arm 2: the submit completes')}
${assert(`${blocked('sub2')}`, 'arm 2: the submit had to wait for the flag')}`

// ---- ARM 3: submit vs HR rule, both orders (G2: a flag that writes nothing; the case is open) ---------------------------------------------------------------------------
const flagG2 = `${prep}
${seedSubmit('G2', 'G2', 'New St', 'Brgy 1', 'Old City', 'c1')}
SELECT public.accessibility_address_flag(${idOf('c1')}, 0, ${lit(u('S1'))}, 'wrong_address', 'knows_area', NULL);
${CASE_OPEN('k1', 'G2')}`
const arm3a = `${flagG2}
${conn('h')} ${conn('s', 'G2')}
${hold('h', 'rule', RULE('k1', 'G2', 'address_correct'))}
${send('s', 'sub2', SUBMIT('G2', 'Newer St', 'Brgy 1', 'Old City'))} ${wait('s', 'sub2')}
${commit('h')} ${fin('s', 'sub2')}
INSERT INTO fx.ids SELECT 'c2', report_id FROM public.accessibility_address_checks WHERE employee_id = ${lit(e('G2'))} ORDER BY seq DESC LIMIT 1;`
const arm3aCheck = `${assert(`${code('rule')} = 'ok'`, 'arm 3a: the rule succeeds')}
${assert(`${out('sub2')} = 'ok' AND ${caseCol('G2', 'status')} = 'ruled' AND ${nOpen('G2')} = 0`, 'arm 3a: the case is ruled and the submit completes')}
${assert(`${chk('c2')} = 'waiting' AND ${chk('c2', 'chain_before_confirmed')} = 'true' AND ${chk('c2', 'before_street')} = 'New St'`, 'arm 3a: the submit waited, then read the HR-confirmed address as its before address (a normal waiting check)')}
${assert(`${addr('G2')} = 'Newer St/Brgy 1/Old City'`, 'arm 3a: the guard\'s update after the ruling stands')}
${assert(`${conf('G2')} = 'hr/New St' AND ${chk('c1')} = 'hr_ruled'`, 'arm 3a: the HR confirmed row is the ruled address, the flagged check is hr_ruled')}`

const arm3b = `${flagG2}
${conn('s', 'G2')} ${conn('h')}
${hold('s', 'sub2', SUBMIT('G2', 'Newer St', 'Brgy 1', 'Old City'))}
${send('h', 'rule', RULE('k1', 'G2', 'address_correct'))} ${wait('h', 'rule')}
${commit('s')} ${fin('h', 'rule')}
INSERT INTO fx.ids SELECT 'c2', report_id FROM public.accessibility_address_checks WHERE employee_id = ${lit(e('G2'))} ORDER BY seq DESC LIMIT 1;`
const arm3bCheck = `${assert(`${code('rule')} = 'ok'`, 'arm 3b: the rule completes after the submit')}
${assert(`${chk('c2')} = 'case_open' AND ${reportCol('c2', 'address_line_1')} = 'New St'`, 'arm 3b: the submit saw the OPEN case: its check is case_open and the report holds the locked address')}
${assert(`${addr('G2')} = 'New St/Brgy 1/Old City'`, 'arm 3b: the address was not changed by the submit')}
${assert(`${caseCol('G2', 'status')} = 'ruled' AND ${nOpen('G2')} = 0 AND ${conf('G2')} = 'hr/New St' AND ${chk('c1')} = 'hr_ruled'`, 'arm 3b: the case is ruled once, HR confirmed the unchanged address')}`

// ---- ARM 4: unflag vs rule (G: the flag restores 'Old St'; the unflag would put the sent address back) -----------------------------------------------------------------
const flagG = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
SELECT public.accessibility_address_flag(${idOf('c1')}, 0, ${lit(u('S1'))}, 'wrong_address', 'knows_area', NULL);
${CASE_OPEN('k1', 'G')}`
const arm4a = `${flagG}
${conn('h')} ${conn('r')}
${hold('h', 'unflag', UNFLAG('k1', 'c1', 'S1'))}
${send('r', 'rule', RULE('k1', 'G', 'keep_old'))} ${wait('r', 'rule')}
${commit('h')} ${fin('r', 'rule')}`
const arm4aCheck = `${assert(`${code('unflag')} = 'ok'`, 'arm 4a: the unflag wins')}
${assert(`${code('rule')} = 'wrong_status'`, 'arm 4a: the rule that waited for it answers wrong_status')}
${assert(`${caseCol('G', 'status')} = 'withdrawn' AND ${nOpen('G')} = 0 AND ${chk('c1')} = 'confirmed'`, 'arm 4a: case withdrawn, check confirmed')}
${assert(`${addr('G')} = 'New St/Brgy 1/Old City' AND ${conf('G')} = 'supervisor/New St'`, 'arm 4a: the sent address is back and confirmed by the supervisor')}`
const arm4b = `${flagG}
${conn('h')} ${conn('x')}
${hold('h', 'rule', RULE('k1', 'G', 'keep_old'))}
${send('x', 'unflag', UNFLAG('k1', 'c1', 'S1'))} ${wait('x', 'unflag')}
${commit('h')} ${fin('x', 'unflag')}`
const arm4bCheck = `${assert(`${code('rule')} = 'ok'`, 'arm 4b: the rule wins')}
${assert(`${code('unflag')} = 'wrong_status'`, 'arm 4b: the unflag that waited for it answers wrong_status')}
${assert(`${caseCol('G', 'status')} = 'ruled' AND ${nOpen('G')} = 0 AND ${chk('c1')} = 'hr_ruled'`, 'arm 4b: case ruled, check hr_ruled')}
${assert(`${addr('G')} = 'Old St/Brgy 1/Old City' AND ${conf('G')} = 'hr/Old St'`, 'arm 4b: the restored address stays and HR confirmed it')}`

// ---- ARM 5: a held employees row (the import stand-in) -> the flag gives up busy after lock_timeout, nothing written ---------------------------------------------------------
const arm5 = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
INSERT INTO fx.note SELECT 'fp', fx.fp(${lit(e('G'))});
${conn('imp')} ${conn('f')}
${hold('imp', 'imp_lock', `SELECT 1::text FROM public.employees e WHERE e.id IN (${lit(e('G'))}) ORDER BY e.id FOR NO KEY UPDATE`)}
${send('f', 'flag', FLAG('c1', 'S1'))} ${wait('f', 'flag')} ${fin('f', 'flag')}
${commit('imp')}`
const arm5Check = `${assert(`${out('flag')} = '55P03'`, 'arm 5: the flag must fail with lock_not_available (55P03) once its lock_timeout passes')}
${assert(`(SELECT ms FROM fx.out WHERE step = 'flag') BETWEEN 4500 AND 9000`, 'arm 5: the flag waited for its 5 s lock_timeout (it neither failed at once nor hung)')}
${assert(`fx.fp(${lit(e('G'))}) = (SELECT v FROM fx.note WHERE k = 'fp')`, 'arm 5: nothing was written (cases, events, audit, notices, checks, address all as before)')}
${assert(`${chk('c1')} = 'waiting' AND ${nOpen('G')} = 0`, 'arm 5: the check is still waiting, no case')}
${assert(`pg_try_advisory_xact_lock(hashtext('option_list'))`, 'arm 5: the failed flag left no option_list advisory lock behind')}`

// ---- ARM 6: option_list_rename (exclusive advisory) ----------------------------------------------------------------------------------------------------------------
// 6b: the rename queues for the exclusive lock behind an in-flight submit; both complete, the submit first
const arm6b = `${prep}
${conn('s', 'G')} ${conn('r')}
${hold('s', 'sub', SUBMIT('G', 'New St', 'Brgy 1', 'Old City'))}
${send('r', 'ren', `SELECT fx.rename_city('Old City', 'New City')::text`)} ${wait('r', 'ren')}
${commit('s')} ${fin('r', 'ren')}
INSERT INTO fx.ids SELECT 'c1', report_id FROM public.accessibility_address_checks WHERE employee_id = ${lit(e('G'))} ORDER BY seq DESC LIMIT 1;`
const arm6bCheck = `${noDeadlock('arm 6b')}
${assert(`${out('sub')} = 'ok' AND ${out('ren')} = 'ok'`, 'arm 6b: both complete')}
${assert(`${chk('c1', 'sent_city')} = 'Old City' AND ${addr('G')} = 'New St/Brgy 1/New City'`, 'arm 6b: the submit committed first (its check keeps the city it saw), the rename then rewrote the guard row')}`
// 6c: the rename holds the lock and THEN rewrites the guard's row while a submit is waiting: the submit must wait at the advisory lock holding no row
const arm6c = `${prep}
${conn('s', 'G')} ${conn('r')}
${begin('r')} ${send('r', 'ren_lock', 'SELECT fx.rename_lock()::text')} ${fin('r', 'ren_lock')}
${send('s', 'sub', SUBMIT('G', 'New St', 'Brgy 1', 'Old City'))} ${wait('s', 'sub')}
${send('r', 'ren_apply', `SELECT fx.rename_apply('Old City', 'New City')::text`)} ${fin('r', 'ren_apply')}
${commit('r')} ${fin('s', 'sub')}
INSERT INTO fx.ids SELECT 'c1', report_id FROM public.accessibility_address_checks WHERE employee_id = ${lit(e('G'))} ORDER BY seq DESC LIMIT 1;`
const arm6cCheck = `${noDeadlock('arm 6c')}
${assert(`${out('ren_apply')} = 'ok' AND ${out('sub')} = 'ok'`, 'arm 6c: the rename rewrote the guard row without waiting for the submit, and the submit completed')}
${assert(`${chk('c1', 'before_city')} = 'New City' AND ${addr('G')} = 'New St/Brgy 1/New City'`, 'arm 6c: the submit ran after the rename (it read the renamed city, the canon trigger kept it renamed)')}`
// 6d: the same with a flag, which reads the renamed city through the option alias
const arm6d = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
${conn('f')} ${conn('r')}
${begin('r')} ${send('r', 'ren_lock', 'SELECT fx.rename_lock()::text')} ${fin('r', 'ren_lock')}
${send('f', 'flag', FLAG('c1', 'S1'))} ${wait('f', 'flag')}
${send('r', 'ren_apply', `SELECT fx.rename_apply('Old City', 'New City')::text`)} ${fin('r', 'ren_apply')}
${commit('r')} ${fin('f', 'flag')}`
const arm6dCheck = `${noDeadlock('arm 6d')}
${assert(`${out('ren_apply')} = 'ok' AND ${code('flag')} = 'ok'`, 'arm 6d: the rename and the flag both complete')}
${assert(`${field('flag', 'restore_outcome')} = 'restored' AND ${addr('G')} = 'Old St/Brgy 1/New City' AND ${nOpen('G')} = 1`, 'arm 6d: the flag compared the sent city "Old City" with the renamed "New City" through the alias, restored the old street and opened one case')}`

// ---- ARM 7: two submits of one guard -----------------------------------------------------------------------------------------------------------------------------
const arm7 = `${prep}
${conn('s1', 'G')} ${conn('s2', 'G')}
${hold('s1', 'subA', SUBMIT('G', 'Street A', 'Brgy 1', 'Old City'))}
${send('s2', 'subB', SUBMIT('G', 'Street B', 'Brgy 1', 'Old City'))} ${wait('s2', 'subB')}
${commit('s1')} ${fin('s2', 'subB')}
INSERT INTO fx.ids SELECT 'cA', report_id FROM public.accessibility_address_checks WHERE sent_street = 'Street A';
INSERT INTO fx.ids SELECT 'cB', report_id FROM public.accessibility_address_checks WHERE sent_street = 'Street B';`
const arm7Check = `${assert(`${out('subA')} = 'ok' AND ${out('subB')} = 'ok'`, 'arm 7: both submits complete')}
${assert(`${chk('cA', 'seq')}::bigint < ${chk('cB', 'seq')}::bigint`, 'arm 7: seq order = lock order (the first committer has the lower seq)')}
${assert(`${nWaiting('G')} = 1 AND ${chk('cB')} = 'waiting' AND ${chk('cA')} = 'superseded' AND ${chk('cA', 'superseded_by')} = ${chk('cB', 'report_id')}`, 'arm 7: exactly one waiting check, the newest; the first is superseded by it')}
${assert(`${chk('cB', 'before_street')} = 'Street A' AND ${chk('cB', 'chain_before_street')} = 'Old St'`, "arm 7: the second read the first's committed address and inherited the restore target")}
${assert(`${addr('G')} = 'Street B/Brgy 1/Old City'`, 'arm 7: the second update stands')}`

// ---- ARM 8 (F7): three sessions, the real import lock sequence -------------------------------------------------------------------------------------------------------
const arm8 = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
INSERT INTO fx.note SELECT 'fp', fx.fp(${lit(e('G'))});
${conn('imp')} ${conn('f')} ${conn('r')}
${hold('imp', 'imp_lock', `SELECT 1::text FROM public.employees e WHERE e.id IN (${lit(e('G'))}) ORDER BY e.id FOR NO KEY UPDATE`)}
${send('f', 'flag', FLAG('c1', 'S1'))} ${wait('f', 'flag')}
${send('r', 'ren', `SELECT fx.rename_city('Old City', 'New City')::text`)} ${wait('r', 'ren')}
${send('imp', 'imp_upd', `UPDATE public.employees SET religion = 'Catholic' WHERE id = ${lit(e('G'))}`)} ${wait('imp', 'imp_upd', true)}
${fin('imp', 'imp_upd')}
${commit('imp')} ${fin('f', 'flag')} ${fin('r', 'ren')}`
// the F7 criterion: no deadlock, all three complete; or, if a lock_timeout occurs, it is F6's flag alone that failed busy (55P03) with nothing partially written
const arm8Check = `${noteAll('arm 8 observed')}
${assert(`NOT EXISTS (SELECT 1 FROM fx.out WHERE outcome = '40P01')`, 'arm 8: a transaction was killed as a deadlock victim (40P01)')}
${assert(`${out('imp_upd')} = 'ok' AND ${out('ren')} = 'ok'`, 'arm 8: the import and the rename must both complete')}
${assert(`${out('flag')} = 'ok' OR ${out('flag')} = '55P03'`, 'arm 8: the flag must complete or fail busy (55P03), nothing else')}
${assert(`${out('flag')} <> 'ok' OR (${code('flag')} = 'ok' AND ${nOpen('G')} = 1 AND ${field('flag', 'restore_outcome')} = 'restored')`, 'arm 8: a completed flag opened its case')}
${assert(`${out('flag')} = 'ok' OR (${nOpen('G')} = 0 AND ${chk('c1')} = 'waiting' AND (SELECT count(*) FROM public.accessibility_address_check_events WHERE event = 'flagged') = 0)`, 'arm 8: a flag that failed busy left no case, no event, and its check still waits')}
${assert(`(SELECT religion FROM public.employees WHERE id = ${lit(e('G'))}) = 'Catholic' AND ${addr('G')} LIKE '%/New City'`, 'arm 8: the import and the rename both landed')}`

// ---- ARM 9: an unassignment in flight vs a flag (R3-g assignment lock) ---------------------------------------------------------------------------------------------
const unassign = `DELETE FROM public.detachment_supervisors WHERE employee_id = ${lit(e('S1'))} AND detachment_id = ${lit(id(D1))}`
const arm9a = (lenient) => `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
INSERT INTO fx.note SELECT 'fp', fx.fp(${lit(e('G'))});
${conn('u')} ${conn('f')}
${hold('u', 'unassign', unassign)}
${send('f', 'flag', FLAG('c1', 'S1'))} ${wait('f', 'flag', lenient)}
${commit('u')} ${fin('f', 'flag')}`
const arm9aCheck = `${assert(`${code('flag')} = 'not_in_scope'`, 'arm 9a: a flag made while the actor\'s unassignment was in flight must be refused not_in_scope once it commits')}
${assert(`fx.fp(${lit(e('G'))}) = (SELECT v FROM fx.note WHERE k = 'fp')`, 'arm 9a: the refused flag wrote nothing')}
${assert(`${nOpen('G')} = 0 AND ${chk('c1')} = 'waiting' AND ${addr('G')} = 'New St/Brgy 1/Old City'`, 'arm 9a: no case, the check still waits, the address is untouched')}
${assert(`${blocked('flag')}`, 'arm 9a: the flag had to wait for the unassignment')}
${assert(`(SELECT count(*) FROM public.detachment_supervisors WHERE employee_id = ${lit(e('S1'))}) = 0`, 'arm 9a: the unassignment committed')}`
const arm9b = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
${conn('u')} ${conn('f')}
${hold('f', 'flag', FLAG('c1', 'S1'))}
${send('u', 'unassign', unassign)} ${wait('u', 'unassign')}
${commit('f')} ${fin('u', 'unassign')}`
const arm9bCheck = `${assert(`${code('flag')} = 'ok' AND ${nOpen('G')} = 1`, 'arm 9b: the flag that locked the assignment first commits in scope and opens its case')}
${assert(`${out('unassign')} = 'ok' AND (SELECT count(*) FROM public.detachment_supervisors WHERE employee_id = ${lit(e('S1'))}) = 0`, 'arm 9b: the unassignment waited, then completed')}`

// ---- ARM 10: login reassignment in flight vs a flag (the actor's holder rows) ----------------------------------------------------------------------------------------------
const arm10a = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
INSERT INTO fx.note SELECT 'fp', fx.fp(${lit(e('G'))});
${conn('u')} ${conn('f')}
${begin('u')} ${send('u', 'reassign1', `UPDATE public.employees SET user_id = NULL WHERE id = ${lit(e('S1'))}`)} ${fin('u', 'reassign1')}
${send('u', 'reassign2', `UPDATE public.employees SET user_id = ${lit(u('S1'))} WHERE id = ${lit(e('OTH'))}`)} ${fin('u', 'reassign2')}
${send('f', 'flag', FLAG('c1', 'S1'))} ${wait('f', 'flag')}
${commit('u')} ${fin('f', 'flag')}`
const arm10aCheck = `${assert(`${code('flag')} = 'not_in_scope'`, 'arm 10a: a flag made while the actor\'s login was being moved must be refused not_in_scope (the holder set changed under the lock)')}
${assert(`fx.fp(${lit(e('G'))}) = (SELECT v FROM fx.note WHERE k = 'fp')`, 'arm 10a: the refused flag wrote nothing')}
${assert(`${nOpen('G')} = 0 AND ${chk('c1')} = 'waiting'`, 'arm 10a: no case, the check still waits')}
${assert(`(SELECT user_id FROM public.employees WHERE id = ${lit(e('OTH'))}) = ${lit(u('S1'))}`, 'arm 10a: the reassignment committed')}`
const arm10b = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
${conn('u')} ${conn('f')}
${hold('f', 'flag', FLAG('c1', 'S1'))}
${send('u', 'reassign', `UPDATE public.employees SET user_id = NULL WHERE id = ${lit(e('S1'))}`)} ${wait('u', 'reassign')}
${commit('f')} ${fin('u', 'reassign')}`
const arm10bCheck = `${assert(`${code('flag')} = 'ok' AND ${nOpen('G')} = 1`, 'arm 10b: the flag that locked the holder row first commits in scope')}
${assert(`${out('reassign')} = 'ok' AND (SELECT user_id FROM public.employees WHERE id = ${lit(e('S1'))}) IS NULL`, 'arm 10b: the reassignment waited, then completed')}`

// ---- ARM F3a: the import (supervisor's row 101 first, guard row 111 second) vs a flag whose actor's employee id is LOWER than the guard's -----------------------------------
const armF3a = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
${conn('imp')} ${conn('f')}
${begin('imp')}
${send('imp', 'imp_decl', `DECLARE c NO SCROLL CURSOR FOR SELECT e.id::text FROM public.employees e WHERE e.id IN (${lit(e('S1'))}, ${lit(e('G'))}) ORDER BY e.id FOR NO KEY UPDATE`)} ${fin('imp', 'imp_decl')}
${send('imp', 'imp_first', 'FETCH 1 FROM c')} ${fin('imp', 'imp_first')}
${send('f', 'flag', FLAG('c1', 'S1'))} ${wait('f', 'flag')}
${send('imp', 'imp_rest', 'FETCH ALL FROM c')} ${fin('imp', 'imp_rest')}
${commit('imp')} ${fin('f', 'flag')}`
const armF3aCheck = `${noDeadlock('arm F3a')}
${assert(`${out('imp_first')} = 'ok' AND ${out('imp_rest')} = 'ok'`, 'arm F3a: the import locked both rows')}
${assert(`${code('flag')} = 'ok' AND ${nOpen('G')} = 1 AND ${field('flag', 'restore_outcome')} = 'restored' AND ${addr('G')} = 'Old St/Brgy 1/Old City'`, 'arm F3a: the flag completed after the import (it waited at the supervisor row, holding no guard row)')}`

// ---- ARM F3b: two peer supervisors flag each other's updates; a third session holds the row both need first --------------------------------------------------------------
const armF3b = `${prep}
${seedSubmit('S1', 'S1', 'S1 New', 'Brgy 1', 'Old City', 'cS1')}
${seedSubmit('S2', 'S2', 'S2 New', 'Brgy 1', 'Old City', 'cS2')}
${conn('h')} ${conn('a')} ${conn('b')}
${hold('h', 'hold', `SELECT 1::text FROM public.employees e WHERE e.id = ${lit(e('S2'))} FOR NO KEY UPDATE`)}
${send('a', 'flagA', FLAG('cS2', 'S1'))} ${wait('a', 'flagA')}
${send('b', 'flagB', FLAG('cS1', 'S2'))} ${wait('b', 'flagB')}
${commit('h')} ${fin('a', 'flagA')} ${fin('b', 'flagB')}`
const armF3bCheck = `${noDeadlock('arm F3b')}
${assert(`${code('flagA')} = 'ok' AND ${code('flagB')} = 'ok'`, "arm F3b: both peers' flags complete")}
${assert(`(SELECT count(*) FROM public.accessibility_address_cases WHERE status = 'open') = 2 AND ${chk('cS1')} = 'flagged' AND ${chk('cS2')} = 'flagged'`, 'arm F3b: both updates flagged, one open case each')}
${assert(`${addr('S1')} = 'S1 St/Brgy 1/Old City' AND ${addr('S2')} = 'S2 St/Brgy 1/Old City'`, 'arm F3b: both addresses restored')}
${assert(`(SELECT min(id) FROM public.accessibility_address_check_events WHERE event = 'flagged' AND check_id = ${idOf('cS2')}) < (SELECT min(id) FROM public.accessibility_address_check_events WHERE event = 'flagged' AND check_id = ${idOf('cS1')})`, 'arm F3b: lock order: the flag that took the lower row first (A, which holds 101) commits first')}`

// ---- ARM B3: S1 files their own update while deciding on G's. A third session holds S1's profile FOR SHARE so the submit stops at the profile UPDATE (old order: already holding S1's employee row) ---
const armB3 = `${prep}
${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}
${conn('h')} ${conn('a', 'S1')} ${conn('b')}
${hold('h', 'hold', `SELECT 1::text FROM public.profiles WHERE id = ${lit(u('S1'))} FOR SHARE`)}
${send('a', 'selfSubmit', SUBMIT('S1', 'S1 New', 'Brgy 1', 'Old City'))} ${wait('a', 'selfSubmit')}
${send('b', 'decide', FLAG('c1', 'S1'))} ${wait('b', 'decide', true)}
${commit('h')} ${fin('a', 'selfSubmit')} ${fin('b', 'decide')}`
const armB3Check = `${noDeadlock('arm B3')}
${assert(`${out('selfSubmit')} = 'ok' AND ${out('decide')} = 'ok'`, 'arm B3: the supervisor\'s own filing and the decision both complete')}
${assert(`${code('decide')} = 'ok' AND ${nOpen('G')} = 1 AND ${chk('c1')} = 'flagged'`, 'arm B3: the decision flagged the guard\'s update')}
${assert(`(SELECT count(*) FROM public.accessibility_reports WHERE employee_id = ${lit(e('S1'))}) = 1 AND ${addr('S1')} = 'S1 New/Brgy 1/Old City'`, 'arm B3: the supervisor\'s own update was filed')}`

// ---- ARM R1 (#3153): HR reclassifies guard G (login selected) while G files. The reclassify is parked on the history table AFTER its first locks (old order: the employee row;
// fixed order: the login profile, then the employee row); the submit then takes the login profile (old) or queues on it (fixed); the park is released. Old order: the reclassify
// holds the employee row and asks for the profile the submit holds, the submit asks for the employee row = a lock cycle (40P01).
// The reclassify's world is added here, on top of the fixture (a stand-in for the columns / tables it names; the function text and operational_roles_for_employee_type are real).
const reclassWorld = (fn) => `
ALTER TABLE public.employees ADD COLUMN employee_type text NOT NULL DEFAULT 'guard', ADD COLUMN position text;
ALTER TABLE public.detachments ADD COLUMN status text NOT NULL DEFAULT 'operational';
ALTER TABLE public.detachment_supervisors ADD COLUMN position text;
CREATE TABLE public.clients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), gapless_store_groups boolean NOT NULL DEFAULT false);
CREATE TABLE public.supervisor_profiles (employee_id uuid PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE);
CREATE TABLE public.employee_classification_changes (id bigserial PRIMARY KEY, employee_id uuid NOT NULL, guard_code text, from_type text, to_type text, direction text,
  detachment_id uuid, position text, reason text, changed_by uuid);
${OPROLES}
${fn}`
const reclassCall = `SELECT public.reclassify_employee(${lit(e('G'))}, 'guard', 'supervisor', 'race', NULL, ARRAY[${lit(u('G'))}]::uuid[], NULL, 'Supervisor', NULL)::text`
const armR1 = (fn) => `${prep}
${reclassWorld(fn)}
${conn('h')} ${conn('r')} ${conn('s', 'G')}
${hold('h', 'park', 'LOCK TABLE public.employee_classification_changes IN ACCESS EXCLUSIVE MODE')}
${send('r', 'reclass', reclassCall)} ${wait('r', 'reclass')}
${send('s', 'submit', SUBMIT('G', 'Race St', 'Brgy 1', 'Old City'))} ${wait('s', 'submit')}
${commit('h')} ${fin('r', 'reclass')} ${fin('s', 'submit')}`
const armR1Check = `${noDeadlock('arm R1')}
${assert(`${out('reclass')} = 'ok' AND ${out('submit')} = 'ok'`, 'arm R1: the reclassify and the guard\'s filing both complete')}
${assert(`(SELECT employee_type FROM public.employees WHERE id = ${lit(e('G'))}) = 'supervisor' AND (SELECT roles FROM public.profiles WHERE id = ${lit(u('G'))}) = ARRAY['guard','supervisor']`, 'arm R1: the guard was reclassified and the login roles follow')}
${assert(`(SELECT count(*) FROM public.accessibility_reports WHERE employee_id = ${lit(e('G'))}) = 1 AND ${addr('G')} = 'Race St/Brgy 1/Old City'`, 'arm R1: the filing was recorded')}`

const arms = [
  {
    name: 'SMOKE: the migration loads into the fixture; a guard files through the real submit RPC and a supervisor flags it (restored, one open case)',
    inject: `${prep}\n${seedSubmit('G', 'G', 'New St', 'Brgy 1', 'Old City', 'c1')}\nSELECT public.accessibility_address_flag(${idOf('c1')}, 0, ${lit(u('S1'))}, 'wrong_address', 'knows_area', NULL);`,
    check: `${assert(`${nOpen('G')} = 1 AND ${addr('G')} = 'Old St/Brgy 1/Old City' AND ${chk('c1')} = 'flagged'`, 'smoke: the flag restored the old address and opened one case')}`,
    expect: 'pass',
  },
  { name: 'ARM 1: submit first vs flag -> the flag waits, answers wrong_status; no case; the address is the submit\'s', inject: arm1, check: arm1Check, expect: 'pass' },
  { name: 'ARM 2: flag first vs submit -> the submit waits, sees the open case: address unchanged, snapshot = locked address, check case_open', inject: arm2, check: arm2Check, expect: 'pass' },
  {
    name: 'ARM 2 CONTROL: the flag without the guard employee row lock -> the submit does not wait and changes the address under the case',
    payload: wrap(noGuardRowLock), inject: arm2, check: arm2Check, expectError: 'arm 2',
  },
  { name: 'ARM 3a: HR rule first vs submit -> the submit waits, then files a normal waiting check from the HR-confirmed address', inject: arm3a, check: arm3aCheck, expect: 'pass' },
  { name: 'ARM 3b: submit first vs HR rule -> the rule waits; the submit saw the open case; the rule then rules', inject: arm3b, check: arm3bCheck, expect: 'pass' },
  { name: 'ARM 4a: unflag first vs rule -> the rule answers wrong_status (case withdrawn)', inject: arm4a, check: arm4aCheck, expect: 'pass' },
  { name: 'ARM 4b: rule first vs unflag -> the unflag answers wrong_status (case ruled)', inject: arm4b, check: arm4bCheck, expect: 'pass' },
  { name: 'ARM 5: a held employees row (import stand-in) -> the flag fails 55P03 after lock_timeout, nothing written', inject: arm5, check: arm5Check, expect: 'pass' },
  { name: 'ARM 6b: rename queued behind an in-flight submit -> both complete, the submit first', inject: arm6b, check: arm6bCheck, expect: 'pass' },
  { name: 'ARM 6c: rename takes the lock then rewrites the guard row while a submit waits -> the submit waits at the advisory lock, no deadlock', inject: arm6c, check: arm6cCheck, expect: 'pass' },
  { name: 'ARM 6d: the same with a flag -> no deadlock, the flag reads the renamed city through the alias', inject: arm6d, check: arm6dCheck, expect: 'pass' },
  { name: 'ARM 7: two submits of one guard -> seq order = lock order, exactly one waiting', inject: arm7, check: arm7Check, expect: 'pass' },
  { name: 'ARM 8 (F7): the real import lock sequence + a queued exclusive rename + a flag -> no deadlock, all three complete', inject: arm8, check: arm8Check, expect: 'pass' },
  { name: 'ARM 9a: an unassignment in flight vs a flag -> the flag waits on the assignment lock, then refuses not_in_scope', inject: arm9a(false), check: arm9aCheck, expect: 'pass' },
  { name: 'ARM 9b: flag first -> the unassignment waits, the flag commits in scope', inject: arm9b, check: arm9bCheck, expect: 'pass' },
  {
    name: 'ARM 9 CONTROL: without the assignment lock the flag does not wait and flags for an actor that is no longer assigned',
    payload: wrap(noAssignmentLock), inject: arm9a(true), check: arm9aCheck, expectError: 'arm 9a',
  },
  { name: 'ARM 10a: login reassignment in flight vs a flag -> the flag waits on the holder row, then refuses not_in_scope', inject: arm10a, check: arm10aCheck, expect: 'pass' },
  { name: 'ARM 10b: flag first -> the reassignment waits, the flag commits in scope', inject: arm10b, check: arm10bCheck, expect: 'pass' },
  { name: 'ARM F3a: the import locks the supervisor row (id < guard id) first -> no deadlock with a flag, both complete', inject: armF3a, check: armF3aCheck, expect: 'pass' },
  {
    name: 'ARM F3a CONTROL: the guard row locked before the actor\'s holder rows deadlocks against the import',
    payload: wrap(guardFirst), inject: armF3a, check: armF3aCheck, expectError: 'arm F3a: a transaction was killed as a deadlock victim (40P01)',
  },
  { name: 'ARM B3 (R2-B3): a supervisor files their own update while deciding on another guard\'s -> no deadlock, both complete', inject: armB3, check: armB3Check, expect: 'pass' },
  {
    name: 'ARM B3 CONTROL: the submit without the linked-profile pre-lock (employee row first) deadlocks against the decision',
    payload: wrap(MIG, submitRowFirst), inject: armB3, check: armB3Check, expectError: 'arm B3: a transaction was killed as a deadlock victim (40P01)',
  },
  { name: 'ARM R1 (#3153): reclassify_employee (login selected) vs the guard\'s own filing -> no deadlock, both complete', inject: armR1(RECLASS_FIXED), check: armR1Check, expect: 'pass' },
  {
    name: 'ARM R1 CONTROL: reclassify_employee as before the fix (employee row first, login profile last) deadlocks against the submit',
    inject: armR1(RECLASS_OLD), check: armR1Check, expectError: 'arm R1: a transaction was killed as a deadlock victim (40P01)',
  },
  { name: 'ARM F3b: two peer supervisors cross-flag each other\'s updates -> no deadlock, both complete in lock order', inject: armF3b, check: armF3bCheck, expect: 'pass' },
  {
    name: 'ARM F3b CONTROL: the guard row locked first deadlocks the peers',
    payload: wrap(guardFirst), inject: armF3b, check: armF3bCheck, expectError: 'arm F3b: a transaction was killed as a deadlock victim (40P01)',
  },
]

export default { fixture, payload: wrap(MIG), arms }
