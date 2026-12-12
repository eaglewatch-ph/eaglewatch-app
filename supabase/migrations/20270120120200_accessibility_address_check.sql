-- 20270120120200_accessibility_address_check.sql
--
-- F6: supervisors confirm or flag the address in each guard Accessibility update. THIS FILE (PR 1) holds the records, the report write paths and the
-- HR side; the supervisor and guard side (PR 2) only reads and calls what is created here.
--
-- WHAT THIS CREATES (Tasks 1-5)
--   * Five service-role-only tables (RLS on, NO policy, no session grant): accessibility_address_checks (one row per report filed from deploy on),
--     accessibility_address_cases (one HR case per flag), accessibility_address_confirmed (the guard's current confirmed address),
--     accessibility_address_check_events (the log, never holds a private note), accessibility_address_check_settings (one row, live_since).
--   * accessibility_address_check_seq: "newest" = highest seq, assigned while the guard's employees row is locked (never submitted_at).
--   * _aac_clean, _aac_city_key, _aac_same (STABLE: the city leg resolves through the city option list, so a rename or alias between two writes does
--     not break a comparison), _aac_overdue (the one 7-day rule).
--   * public.submit_accessibility_report is re-created (same signature and ACL as 20270103100000): it takes the shared option-list advisory lock BEFORE
--     the employee row lock (the lock-order fix against option_list_rename), keeps the locked address of a guard with an OPEN case, and records the check
--     row through _aac_record_check in the same transaction.
--   * Report write paths: the policy "accessibility_reports: self insert" and the INSERT grant of authenticated are DROPPED (the DEFINER submit RPC is
--     the only filing path; nothing in app or lib code inserts with a session client). accessibility_reports.submitted_by becomes nullable with
--     ON DELETE SET NULL (it was ON DELETE CASCADE) so that deleting a login cannot hit the NO ACTION check foreign key: the report and its check
--     survive, the employee link stays. A report that has a check row cannot be deleted (23503).
--   * accessibility_reports_address_frozen_guard (BEFORE UPDATE OF address_line_1, address_line_2, city): a session role cannot change the address of a report that has a check row.
--   * Five notification registry rows (three personal, one supervisor, one admin).
--   * Who can check (section 7): _aac_actor_employee, _aac_employee_can_check, _aac_check_scope, _aac_has_checker, and the supervisor decision functions
--     accessibility_address_confirm / _flag / _unflag (jsonb {ok, code, ...}; service_role only). A flag puts the previous address back at once, opens an HR
--     case and writes the guard's in-app notices inside the same transaction. Lock order is documented at the top of section 7.
--   * HR (section 8): _aac_actor_is_admin (any active admin-tier account) and accessibility_address_rule / accessibility_address_hr_decide: the ruling, the
--     address write, the confirmed row, the event, the audit row and both notices commit together; the action matrix is enforced in SQL.
--   * List functions (section 9): accessibility_address_supervisor_list (waiting | recent | count; admin preview by employee id, read-only), accessibility_address_hr_list
--     (cases | needs_hr) and accessibility_address_check_labels, typed tables; the address and the current scope are read in ONE statement; warnings inputs and the
--     clearance result (F5 approver check) ride along; service_role only.
--
-- Prod: only through the owner's click / the review skill's auto-apply (see AGENTS.md). Nothing here changes what a guard sees before PR 2.
--
-- VERIFY AFTER APPLYING (read-only):
--   select c.relname, c.relrowsecurity, (select count(*) from pg_policy p where p.polrelid = c.oid) as policies, c.relacl
--     from pg_class c where c.relname in ('accessibility_address_checks','accessibility_address_cases','accessibility_address_confirmed',
--       'accessibility_address_check_events','accessibility_address_check_settings');                        -- all RLS on, 0 policies, relacl names postgres + service_role only
--   select proname, prosecdef, proconfig, proacl from pg_proc where proname like '\_aac\_%' or proname = 'submit_accessibility_report';
--                                                                  -- _aac_*: prosecdef false, search_path="", no PUBLIC / anon / authenticated entry;
--                                                                  -- submit: prosecdef true, {search_path=public, lock_timeout=5s}, proacl postgres + authenticated + service_role
--   select polname from pg_policy where polrelid = 'public.accessibility_reports'::regclass;                -- no "self insert"
--   select has_table_privilege('authenticated', 'public.accessibility_reports', 'INSERT');                   -- false
--   select is_nullable from information_schema.columns where table_name = 'accessibility_reports' and column_name = 'submitted_by';   -- YES
--   select confdeltype from pg_constraint where conname = 'accessibility_reports_submitted_by_fkey';         -- n (SET NULL)
--   select live_since from public.accessibility_address_check_settings;                                      -- NULL until PR 2's after-deploy migration
--
-- ROLLBACK (owner's go only). Reverting PR 1's code is safe at any time; this SQL only matters if the schema itself must go.
--   1. Restore the old submit function: sed -n '292,463p' supabase/migrations/20270103100000_accessibility_form_settings.sql, run it, then its REVOKE / GRANT
--      (lines 465-466 of that file). Do it BEFORE dropping the tables (the F6 body calls _aac_record_check).
--   2. DROP TABLE public.accessibility_address_check_events, public.accessibility_address_cases, public.accessibility_address_confirmed,
--      public.accessibility_address_checks, public.accessibility_address_check_settings;  DROP SEQUENCE public.accessibility_address_check_seq;
--      DROP FUNCTION public._aac_record_check(uuid, uuid, text, text, text, uuid, timestamptz, uuid), public._aac_same(text, text, text, text, text, text),
--      public._aac_city_key(text), public._aac_clean(text), public._aac_overdue(timestamptz, timestamptz, timestamptz);
--      and the section 7 functions (before the tables): DROP FUNCTION public.accessibility_address_confirm(uuid, integer, uuid, text),
--      public.accessibility_address_flag(uuid, integer, uuid, text, text, text), public.accessibility_address_unflag(uuid, integer, uuid, text),
--      public._aac_lock_for_decision(uuid, uuid), public._aac_audit(uuid, text, text, uuid, jsonb), public._aac_notify_guard(uuid[], text, bigint, text, text, timestamptz),
--      public._aac_guard_recipients(uuid), public._aac_set_address(uuid, text, text, text), public._aac_typed_address(text, text, text), public._aac_city_canon(text),
--      public._aac_actor_is_admin(uuid), public._aac_has_checker(uuid), public._aac_check_scope(uuid, uuid), public._aac_employee_can_check(uuid, uuid),
--      public._aac_actor_employee(uuid);   (section 3 adds the report address guard, dropped with the tables: DROP TRIGGER aac_frozen_address_guard ON public.accessibility_reports;
--      DROP FUNCTION public.accessibility_reports_address_frozen_guard();)   (section 8 adds accessibility_address_rule and accessibility_address_hr_decide, dropped first; section 9 adds
--      accessibility_address_supervisor_list(uuid, text, uuid), accessibility_address_hr_list(uuid, text, integer, integer), accessibility_address_check_labels(uuid[]),
--      public._aac_waiting_ids(uuid, uuid, boolean), _aac_clearance(uuid, text, text, text), _aac_shared_count(uuid, text, text, text), _aac_name(uuid, uuid); drop these first)
--   3. The self-insert policy and grant:
--        CREATE POLICY "accessibility_reports: self insert" ON public.accessibility_reports FOR INSERT TO authenticated
--          WITH CHECK ((( SELECT public.is_active_user()) AND (submitted_by = ( SELECT auth.uid()))));
--        GRANT INSERT ON public.accessibility_reports TO authenticated;
--   4. The submitted_by foreign key (only after step 2, and only if no report has submitted_by NULL; a NULL row means its login was deleted, and
--      restoring CASCADE semantics for those rows is a data decision for the owner):
--        ALTER TABLE public.accessibility_reports DROP CONSTRAINT accessibility_reports_submitted_by_fkey;
--        ALTER TABLE public.accessibility_reports ADD CONSTRAINT accessibility_reports_submitted_by_fkey FOREIGN KEY (submitted_by) REFERENCES auth.users(id) ON DELETE CASCADE;
--        ALTER TABLE public.accessibility_reports ALTER COLUMN submitted_by SET NOT NULL;
--   5. DELETE FROM public.notification_registry WHERE key IN ('accessibility_address_flagged','accessibility_address_flag_withdrawn','accessibility_address_ruled',
--      'accessibility_address_ruled_supervisor','accessibility_address_flag_opened');

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS public.accessibility_address_check_seq;
-- table-grant-ok: accessibility_address_check_seq — only the DEFINER submit function (owner) and service_role draw from it; no session grant on purpose.
REVOKE ALL ON SEQUENCE public.accessibility_address_check_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.accessibility_address_check_seq TO service_role;

CREATE TABLE IF NOT EXISTS public.accessibility_address_checks (
  report_id              uuid        PRIMARY KEY REFERENCES public.accessibility_reports(id),   -- NO ACTION on purpose: a report with a check cannot be deleted
  employee_id            uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  seq                    bigint      NOT NULL UNIQUE,
  submitted_at           timestamptz NOT NULL,
  before_street          text,
  before_barangay        text,
  before_city            text,
  sent_street            text,
  sent_barangay          text,
  sent_city              text,
  chain_before_street    text,
  chain_before_barangay  text,
  chain_before_city      text,
  chain_before_confirmed boolean     NOT NULL,
  status                 text        NOT NULL CHECK (status IN ('waiting', 'carried', 'confirmed', 'flagged', 'superseded', 'case_open', 'hr_ruled')),
  carried_from           uuid,
  superseded_by          uuid,
  decided_by             uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_by_employee    uuid        REFERENCES public.employees(id) ON DELETE SET NULL,
  decided_at             timestamptz,
  decision_version       integer     NOT NULL DEFAULT 0,
  how_checked            text        CHECK (how_checked IN ('knows_area', 'interviewed', 'hr')),
  flag_reason            text        CHECK (flag_reason IN ('wrong_address', 'looks_fake', 'could_not_explain', 'other')),
  flag_note              text        CHECK (char_length(flag_note) <= 500)
);
CREATE INDEX IF NOT EXISTS accessibility_address_checks_employee_seq_idx ON public.accessibility_address_checks (employee_id, seq DESC);
CREATE INDEX IF NOT EXISTS accessibility_address_checks_waiting_idx ON public.accessibility_address_checks (submitted_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS accessibility_address_checks_decided_by_idx ON public.accessibility_address_checks (decided_by);
CREATE INDEX IF NOT EXISTS accessibility_address_checks_decided_by_employee_idx ON public.accessibility_address_checks (decided_by_employee);

CREATE TABLE IF NOT EXISTS public.accessibility_address_cases (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id           uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  check_id              uuid        NOT NULL REFERENCES public.accessibility_address_checks(report_id),   -- NO ACTION, like the check's own report link
  opened_by             uuid,
  opened_at             timestamptz NOT NULL DEFAULT now(),
  restored_street       text,
  restored_barangay     text,
  restored_city         text,
  flagged_street        text,
  flagged_barangay      text,
  flagged_city          text,
  restore_outcome       text        NOT NULL CHECK (restore_outcome IN ('restored', 'changed_since', 'disputed')),
  restored_never_checked boolean    NOT NULL,
  status                text        NOT NULL CHECK (status IN ('open', 'withdrawn', 'ruled')),
  ruling                text        CHECK (ruling IN ('keep_old', 'accept_flagged', 'typed', 'address_correct', 'confirm')),
  ruled_by              uuid,
  ruled_at              timestamptz,
  ruled_street          text,
  ruled_barangay        text,
  ruled_city            text
);
CREATE UNIQUE INDEX IF NOT EXISTS accessibility_address_cases_one_open_idx ON public.accessibility_address_cases (employee_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS accessibility_address_cases_check_idx ON public.accessibility_address_cases (check_id);

CREATE TABLE IF NOT EXISTS public.accessibility_address_confirmed (
  employee_id   uuid        PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  street        text,
  barangay      text,
  city          text,
  source        text        NOT NULL CHECK (source IN ('supervisor', 'hr')),
  source_check  uuid,
  confirmed_by  uuid,
  confirmed_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS public.accessibility_address_check_events (
  id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id  uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  check_id     uuid,
  case_id      uuid,
  event        text        NOT NULL CHECK (event IN ('carried', 'superseded', 'confirmed', 'flagged', 'unflagged', 'reflagged', 'hr_confirmed', 'ruled', 'case_open_update')),
  actor        uuid,
  at           timestamptz NOT NULL DEFAULT now(),
  detail       jsonb       NOT NULL DEFAULT '{}'::jsonb      -- never holds flag_note
);
CREATE INDEX IF NOT EXISTS accessibility_address_check_events_employee_idx ON public.accessibility_address_check_events (employee_id, id);

CREATE TABLE IF NOT EXISTS public.accessibility_address_check_settings (
  id          boolean     PRIMARY KEY DEFAULT true CHECK (id),
  live_since  timestamptz
);
INSERT INTO public.accessibility_address_check_settings (id, live_since) VALUES (true, NULL) ON CONFLICT (id) DO NOTHING;

COMMENT ON TABLE public.accessibility_address_checks IS
  'F6: one row per Accessibility report filed after deploy: the address before the update, the address saved, the supervisor decision and its version. Holds a home address: closed to every session role; service role and the _aac_ / accessibility_address_ functions only.';
COMMENT ON TABLE public.accessibility_address_cases IS
  'F6: one HR case per supervisor flag (open, withdrawn, ruled). Holds home addresses; closed to every session role.';
COMMENT ON TABLE public.accessibility_address_confirmed IS
  'F6: the address a supervisor confirmed or HR ruled correct, per guard (the "carried" test). Closed to every session role.';
COMMENT ON TABLE public.accessibility_address_check_events IS
  'F6: the decision log (no addresses beyond the check rows, never the private note). Closed to every session role.';
COMMENT ON TABLE public.accessibility_address_check_settings IS
  'F6: the single settings row. live_since is NULL until PR 2 goes live; the 7-day clock and supervisor decisions read it.';

ALTER TABLE public.accessibility_address_checks         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accessibility_address_cases          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accessibility_address_confirmed      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accessibility_address_check_events   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accessibility_address_check_settings ENABLE ROW LEVEL SECURITY;
-- No policy on purpose: no session role may read or write any of these. Every access is the service-role client or a service-role function.
-- table-grant-ok: accessibility_address_checks — holds home addresses; service role only, session roles have no policy and no grant.
-- table-grant-ok: accessibility_address_cases — holds home addresses; service role only, session roles have no policy and no grant.
-- table-grant-ok: accessibility_address_confirmed — holds home addresses; service role only, session roles have no policy and no grant.
-- table-grant-ok: accessibility_address_check_events — service role only, session roles have no policy and no grant.
-- table-grant-ok: accessibility_address_check_settings — service role only, session roles have no policy and no grant.
REVOKE ALL ON public.accessibility_address_checks, public.accessibility_address_cases, public.accessibility_address_confirmed,
  public.accessibility_address_check_events, public.accessibility_address_check_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.accessibility_address_checks, public.accessibility_address_cases, public.accessibility_address_confirmed,
  public.accessibility_address_check_events, public.accessibility_address_check_settings TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. The comparison helpers (the one definition of "the same address" and "overdue")
-- ---------------------------------------------------------------------------------------------------------------------
-- The F5 cleaner: whitespace collapsed, blank = NULL.
CREATE OR REPLACE FUNCTION public._aac_clean(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = ''
AS $fn$ SELECT NULLIF(public._option_clean_text(p), '') $fn$;

-- A city's identity through the city option list: the option it names (label, else alias, case and space insensitive), else its cleaned lower-case text.
-- READ-ONLY (never the INSERT of _option_list_resolve). NULL for a blank city.
CREATE OR REPLACE FUNCTION public._aac_city_key(p text) RETURNS text
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT COALESCE(
    (SELECT 'o:' || v.id::text FROM public.option_list_values v WHERE v.list_key = 'city' AND lower(v.label) = lower(c.t) LIMIT 1),
    (SELECT 'o:' || al.option_id::text FROM public.option_list_aliases al WHERE al.list_key = 'city' AND al.alias_norm = lower(c.t) LIMIT 1),
    't:' || lower(c.t))
  FROM (SELECT public._aac_clean(p) AS t) c
  WHERE c.t IS NOT NULL
$fn$;

-- Same address = the three cleaned fields equal case-insensitively, compared FIELD BY FIELD (NULL = blank); never a joined string. The city leg goes through
-- the option list, so a rename (option_list_rename rewrites only employees.city and accessibility_reports.city) cannot break a comparison against a stored copy.
CREATE OR REPLACE FUNCTION public._aac_same(s1 text, b1 text, c1 text, s2 text, b2 text, c2 text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT lower(public._aac_clean(s1)) IS NOT DISTINCT FROM lower(public._aac_clean(s2))
     AND lower(public._aac_clean(b1)) IS NOT DISTINCT FROM lower(public._aac_clean(b2))
     AND public._aac_city_key(c1) IS NOT DISTINCT FROM public._aac_city_key(c2)
$fn$;

-- The 7-day rule: the clock starts at the later of the update and go-live; no go-live = never overdue (explicit NULL test: greatest(x, NULL) = x).
-- 168 hours, not '7 days': an hours interval adds exact time whatever the session time zone is.
CREATE OR REPLACE FUNCTION public._aac_overdue(p_submitted_at timestamptz, p_live_since timestamptz, p_now timestamptz) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = ''
AS $fn$
  SELECT COALESCE(p_live_since IS NOT NULL AND p_submitted_at IS NOT NULL
                  AND greatest(p_submitted_at, p_live_since) + interval '168 hours' <= p_now, false)
$fn$;

REVOKE ALL ON FUNCTION public._aac_clean(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_city_key(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_same(text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_overdue(timestamptz, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._aac_clean(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_city_key(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_same(text, text, text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_overdue(timestamptz, timestamptz, timestamptz) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. Report write paths (R2-a, F1)
-- ---------------------------------------------------------------------------------------------------------------------
-- The DEFINER submit RPC is the only filing path: no app or lib code inserts into accessibility_reports with a session client. The DO wrappers
-- keep every DROP out of the top level of the file (the migration tool asks for a confirmation on a top-level DROP that never reaches anyone).
DO $do$ BEGIN
  DROP POLICY IF EXISTS "accessibility_reports: self insert" ON public.accessibility_reports;
END $do$;
REVOKE INSERT ON public.accessibility_reports FROM authenticated;

-- F1: deleting a login must keep working. submitted_by was ON DELETE CASCADE, which would cascade into reports and hit the NO ACTION check link.
DO $do$ BEGIN
  ALTER TABLE public.accessibility_reports ALTER COLUMN submitted_by DROP NOT NULL;
  ALTER TABLE public.accessibility_reports DROP CONSTRAINT IF EXISTS accessibility_reports_submitted_by_fkey;
END $do$;
ALTER TABLE public.accessibility_reports
  ADD CONSTRAINT accessibility_reports_submitted_by_fkey FOREIGN KEY (submitted_by) REFERENCES auth.users(id) ON DELETE SET NULL;

-- R2-B1: a report that has a check row keeps the address it was checked with ("Confirmed by" and HR's case are about that address). The UPDATE policy lets the
-- submitter (and an admin) PATCH the row, so the write boundary refuses an address change for the SESSION roles (recognised by current_setting('role'), like
-- accessibility_reports_confirmation_guard: this function is SECURITY DEFINER because the check table has no session grant). service_role (the option-list rename,
-- HR's decision writers) and the migration role pass. An update that sets an address column to its current value is not a change. The trigger name sorts before
-- option_list_canon_accessibility, so the comparison sees the value as posted, not as the city canon would rewrite it.
CREATE OR REPLACE FUNCTION public.accessibility_reports_address_frozen_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('role') NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF NEW.address_line_1 IS NOT DISTINCT FROM OLD.address_line_1
     AND NEW.address_line_2 IS NOT DISTINCT FROM OLD.address_line_2
     AND NEW.city IS NOT DISTINCT FROM OLD.city THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.accessibility_address_checks c WHERE c.report_id = OLD.id) THEN
    RAISE EXCEPTION 'This update is part of a supervisor address check, so its address can''t be changed.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.accessibility_reports_address_frozen_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_reports_address_frozen_guard() TO service_role;

DO $do$ BEGIN
  DROP TRIGGER IF EXISTS aac_frozen_address_guard ON public.accessibility_reports;
END $do$;
CREATE TRIGGER aac_frozen_address_guard
  BEFORE UPDATE OF address_line_1, address_line_2, city ON public.accessibility_reports
  FOR EACH ROW EXECUTE FUNCTION public.accessibility_reports_address_frozen_guard();

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. Registry rows. The in-app rows of the three personal kinds and the supervisor kind are written by SQL inside the decision transaction (R2-c, F5):
--    mandatory (not switchable off), audience = who the SQL writes them for. The admin kind is best-effort after commit and stays switchable.
-- ---------------------------------------------------------------------------------------------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'accessibility_address_flagged', 'Your address update was flagged',
   'Your supervisor flagged an address update you sent in Accessibility. The in-app row is written by the database when the flag is made.',
   'Deployment', 'high', true, true, ARRAY['in_app']::text[], true, '[{"t":"subject_guard"}]'::jsonb, false, '2026-12-05'),
  ('personal', 'accessibility_address_flag_withdrawn', 'The flag on your address update was withdrawn',
   'Your supervisor withdrew the flag on your address update. The in-app row is written by the database.',
   'Deployment', 'low', false, true, ARRAY['in_app']::text[], true, '[{"t":"subject_guard"}]'::jsonb, false, '2026-12-05'),
  ('personal', 'accessibility_address_ruled', 'HR finished reviewing your address',
   'HR ruled on the address HR was asked to review. The in-app row is written by the database when the ruling is saved.',
   'Deployment', 'medium', false, true, ARRAY['in_app']::text[], true, '[{"t":"subject_guard"}]'::jsonb, false, '2026-12-05'),
  ('supervisor', 'accessibility_address_ruled_supervisor', 'HR ruled on an address you flagged',
   'HR finished reviewing an address you flagged. The in-app row is written by the database (supervisor inbox).',
   'Deployment', 'low', false, true, ARRAY['in_app']::text[], true, '[{"t":"filer"}]'::jsonb, false, '2026-12-05'),
  ('admin', 'accessibility_address_flag_opened', 'A supervisor flagged a guard''s address',
   'A supervisor flagged an address update. Open Address flags to review and rule.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], false, '[{"t":"all_admins"}]'::jsonb, false, '2026-12-05')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic, severity = EXCLUDED.severity,
  action_required = EXCLUDED.action_required, channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
-- enabled deliberately NOT updated on re-apply: an owner switch-off stands.

-- ---------------------------------------------------------------------------------------------------------------------
-- 5. _aac_record_check: called by the DEFINER submit function, inside its transaction, with the guard's employees row ALREADY locked (so it runs as the
--    owner). It records the check row for the report just filed. Not an API: EXECUTE for service_role only.
-- ---------------------------------------------------------------------------------------------------------------------
-- p_case_id: the guard's OPEN case when the submit saw one (then the row is 'case_open' and nothing else changes); NULL otherwise.
-- The "sent" address is READ BACK from the employees row (the address as saved, canonical city). Chain: the newest earlier waiting check P (at most one
-- exists: every new non-case_open check supersedes the earlier waiting ones); when this update's before address equals P's sent address the restore
-- target (chain_before_*, chain_before_confirmed) is inherited from P, else it restarts at this update's own before address.
CREATE OR REPLACE FUNCTION public._aac_record_check(
  p_report_id uuid, p_employee_id uuid, p_before_street text, p_before_barangay text, p_before_city text,
  p_case_id uuid, p_submitted_at timestamptz, p_actor uuid
) RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $fn$
DECLARE
  v_sent  record;
  v_prev  record;
  v_conf  record;
  v_seq   bigint;
  v_status text;
  v_cs text; v_cb text; v_cc text;
  v_cconf boolean;
  v_old   record;
  v_carried uuid;
  v_has_prev boolean;
  v_has_conf boolean;
BEGIN
  SELECT e.street, e.barangay, e.city INTO v_sent FROM public.employees e WHERE e.id = p_employee_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'accessibility_address_check_no_employee' USING ERRCODE = 'P0002';
  END IF;
  v_seq := nextval('public.accessibility_address_check_seq');

  IF p_case_id IS NOT NULL THEN
    -- the posted address was ignored: nothing changed, nothing to check, the case is never touched
    INSERT INTO public.accessibility_address_checks
      (report_id, employee_id, seq, submitted_at, before_street, before_barangay, before_city, sent_street, sent_barangay, sent_city,
       chain_before_street, chain_before_barangay, chain_before_city, chain_before_confirmed, status)
    VALUES
      (p_report_id, p_employee_id, v_seq, p_submitted_at, p_before_street, p_before_barangay, p_before_city, v_sent.street, v_sent.barangay, v_sent.city,
       p_before_street, p_before_barangay, p_before_city, false, 'case_open');
    INSERT INTO public.accessibility_address_check_events (employee_id, check_id, case_id, event, actor, detail)
    VALUES (p_employee_id, p_report_id, p_case_id, 'case_open_update', p_actor, '{}'::jsonb);
    RETURN 'case_open';
  END IF;

  -- lock order: the guard's row is held by the caller; then the guard's check rows in seq order
  PERFORM 1 FROM public.accessibility_address_checks c WHERE c.employee_id = p_employee_id AND c.status = 'waiting' ORDER BY c.seq FOR UPDATE;
  SELECT c.sent_street, c.sent_barangay, c.sent_city, c.chain_before_street, c.chain_before_barangay, c.chain_before_city, c.chain_before_confirmed
    INTO v_prev
    FROM public.accessibility_address_checks c
   WHERE c.employee_id = p_employee_id AND c.status = 'waiting' ORDER BY c.seq DESC LIMIT 1;
  v_has_prev := FOUND;
  SELECT f.street, f.barangay, f.city, f.source_check INTO v_conf FROM public.accessibility_address_confirmed f WHERE f.employee_id = p_employee_id;
  v_has_conf := FOUND;

  IF v_has_prev AND public._aac_same(p_before_street, p_before_barangay, p_before_city, v_prev.sent_street, v_prev.sent_barangay, v_prev.sent_city) THEN
    -- contiguous chain: this update started from the address the earlier waiting update sent
    v_cs := v_prev.chain_before_street; v_cb := v_prev.chain_before_barangay; v_cc := v_prev.chain_before_city; v_cconf := v_prev.chain_before_confirmed;
  ELSE
    -- the address changed under the chain (HR, F5, an import) or there is no chain: the restore target restarts at this update's own before address
    v_cs := p_before_street; v_cb := p_before_barangay; v_cc := p_before_city;
    v_cconf := v_has_conf AND public._aac_same(p_before_street, p_before_barangay, p_before_city, v_conf.street, v_conf.barangay, v_conf.city);
  END IF;

  IF v_has_conf AND public._aac_same(v_sent.street, v_sent.barangay, v_sent.city, v_conf.street, v_conf.barangay, v_conf.city) THEN
    v_status := 'carried';
    v_carried := v_conf.source_check;
  ELSE
    v_status := 'waiting';
  END IF;

  INSERT INTO public.accessibility_address_checks
    (report_id, employee_id, seq, submitted_at, before_street, before_barangay, before_city, sent_street, sent_barangay, sent_city,
     chain_before_street, chain_before_barangay, chain_before_city, chain_before_confirmed, status, carried_from)
  VALUES
    (p_report_id, p_employee_id, v_seq, p_submitted_at, p_before_street, p_before_barangay, p_before_city, v_sent.street, v_sent.barangay, v_sent.city,
     v_cs, v_cb, v_cc, v_cconf, v_status, v_carried);
  IF v_status = 'carried' THEN
    INSERT INTO public.accessibility_address_check_events (employee_id, check_id, event, actor, detail)
    VALUES (p_employee_id, p_report_id, 'carried', p_actor, jsonb_build_object('from', v_carried));
  END IF;

  -- every new non-case_open check supersedes the guard's earlier waiting ones
  FOR v_old IN
    UPDATE public.accessibility_address_checks c SET status = 'superseded', superseded_by = p_report_id
     WHERE c.employee_id = p_employee_id AND c.status = 'waiting' AND c.report_id <> p_report_id
    RETURNING c.report_id
  LOOP
    INSERT INTO public.accessibility_address_check_events (employee_id, check_id, event, actor, detail)
    VALUES (p_employee_id, v_old.report_id, 'superseded', p_actor, jsonb_build_object('by', p_report_id));
  END LOOP;
  RETURN v_status;
END
$fn$;

REVOKE ALL ON FUNCTION public._aac_record_check(uuid, uuid, text, text, text, uuid, timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._aac_record_check(uuid, uuid, text, text, text, uuid, timestamptz, uuid) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 6. The submit RPC records the check (Task 2)
-- ---------------------------------------------------------------------------------------------------------------------
-- The 20270103100000 statement (same signature, SECURITY DEFINER, search_path, lock_timeout, ACL) plus these changes only:
--   1. the shared option-list advisory lock is taken BEFORE the employee row lock (an employees UPDATE OF city and an accessibility_reports INSERT fire the
--      option-list statement trigger that takes the same lock, and option_list_rename takes it EXCLUSIVE before it updates employees);
--   2. when the guard has an OPEN address case, the three posted address arguments are treated as NULL (the locked values are kept and the keys are never
--      listed as changed) and the address keys are exempt from the Required check, so a restored city-only address cannot block the filing;
--   3. the guard's linked login profiles are locked (FOR NO KEY UPDATE, ascending id) before the employee row, the order of the decision writers (R2-B3);
--   4. the report row's submitted_at is read back and _aac_record_check records the check row in the same transaction.
-- Rollback: step 1 of the file header.

CREATE OR REPLACE FUNCTION public.submit_accessibility_report(
  p_employee_id               uuid,
  p_contact_number            text,
  p_civil_status              text,
  p_address_line_1            text,
  p_address_line_2            text,
  p_city                      text,
  p_mode_of_transportation    text,
  p_travel_time_to_detachment text,
  p_travel_time_home          text,
  p_children_visit_frequency  text,
  p_spouse_visit_frequency    text,
  p_had_changes               boolean,
  p_changed_fields            text[]
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp record;
  v_id  uuid;
  v_cf  text[];
  v_had boolean;
  v_cfg jsonb;
  v_bad record;
  v_civil text;
  v_case uuid;
  v_at timestamptz;
  v_pids uuid[];
  v_pids2 uuid[];
  -- the whitespace set of JavaScript's String.prototype.trim() (the action's norm()), because btrim() / TRIM() with one argument strip only spaces: a tab- or newline-only
  -- answer must be as empty here as it is there (#2595 R4-B1)
  -- spelled with chr() so the file holds no backslash-u escape: the migration tool decodes those, and the applied text would differ from the approved file
  v_ws text := chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- F6: the shared option-list lock first, always (an employees UPDATE OF city and the report INSERT fire the option-list statement trigger that takes it, and
  -- option_list_rename takes it EXCLUSIVE before it updates employees): the same order as every other writer, so no inversion with the row lock below
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));

  -- F6 R2-B3: the linked login profiles BEFORE the employee row, the order of reset_profile_setup, link_account_to_employee and the supervisor decisions (the actor's
  -- profile FOR SHARE, then the employee rows): the report INSERT's bump_last_accessibility trigger updates those profiles after the employee row is held, so taking the
  -- row first would deadlock against a decision by this same guard (a supervisor filing their own update while reviewing another guard's). The ids are read unlocked,
  -- only for a caller who holds the row; the row lock below re-reads them and refuses when the set moved in between.
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_pids
    FROM public.employees pe, unnest(array_prepend(pe.user_id, COALESCE(pe.linked_user_ids, '{}'::uuid[]))) x
   WHERE pe.id = p_employee_id AND x IS NOT NULL;
  IF v_uid = ANY (COALESCE(v_pids, '{}'::uuid[])) THEN
    PERFORM 1 FROM public.profiles pr WHERE pr.id = ANY (v_pids) ORDER BY pr.id FOR NO KEY UPDATE;
  END IF;

  -- the ownership read IS the lock (FOR NO KEY UPDATE: the same lock the roster import takes, which does not queue the guard's other inserts): either this
  -- report or an import chunk that holds the row commits first and the other then reads the committed result
  SELECT id, user_id, linked_user_ids, contact_number, civil_status, street, barangay, city, mode_of_transportation,
         travel_time_to_detachment, travel_time_home, children_visit_frequency, spouse_visit_frequency INTO v_emp
    FROM public.employees WHERE id = p_employee_id
     FOR NO KEY UPDATE;
  IF v_emp.id IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;
  IF v_emp.user_id IS DISTINCT FROM v_uid
     AND NOT (v_uid = ANY(COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) THEN
    RAISE EXCEPTION 'Not authorized for this employee';
  END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_pids2
    FROM unnest(array_prepend(v_emp.user_id, COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) x WHERE x IS NOT NULL;
  IF v_pids2 IS DISTINCT FROM v_pids THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;

  -- F6: while HR has an OPEN address case for this guard the address cannot change from the form (a locked or stale form, or a replayed post): the three posted
  -- address arguments become NULL ("not asked"), so the locked values stand and the keys are never listed as changed; they are also exempt from the Required
  -- check below. The row lock above makes the read exact: every decision writer takes the same row lock first.
  SELECT c.id INTO v_case FROM public.accessibility_address_cases c WHERE c.employee_id = p_employee_id AND c.status = 'open';
  IF v_case IS NOT NULL THEN
    p_address_line_1 := NULL; p_address_line_2 := NULL; p_city := NULL;
  END IF;

  -- the roster import writes only contact_number and civil_status on an existing row, so only those can have changed under the guard's open form: for
  -- those two fields the LOCKED row decides whether the report lists them (differs from the submitted value: listed and written, so the guard's
  -- confirmation wins; equal: not listed, whatever the form computed). Other fields in the caller's list are untouched. NULL elements are dropped first (they would make
  -- the ANY tests below NULL and skip the recompute).
  v_cf := array_remove(COALESCE(p_changed_fields, ARRAY[]::text[]), NULL);

  -- Required answers are judged on the EFFECTIVE value: what the guard sent, or the LOCKED row's value when the argument is NULL ("not asked"), with '' (and blanks)
  -- empty. The action's own check read the settings and the row earlier, so a Required change or an admin edit committed since must not let an empty answer be filed.
  -- Status per key = the saved settings' status, else the built-in form's (the same defaults as lib/accessibility/form-settings.ts: every field Required except Line 2),
  -- so it also holds before the first settings save. Contact number and civil status are always Required. The follow-up questions count only when the civil status
  -- asks them. Same refusal sentence as the action's stale-form refusal (the label is the saved one, else the built-in).
  SELECT s.settings INTO v_cfg FROM public.accessibility_form_settings s WHERE s.id;
  v_civil := btrim(COALESCE(p_civil_status, v_emp.civil_status, ''), v_ws);

  -- #2578: the form rules hold inside the filing transaction, so a call made outside the form cannot get round them. The two LOCKED questions (contact number,
  -- civil status) are always on the form, so they must be sent. A key the saved settings mark Hidden is not on the form, so it must arrive as NULL ("not asked"):
  -- a value for it is refused, nothing is written and the admin's value stands (owner decision 2026-11-24, the action's rule 4 and its sentence). The one value
  -- the form always sends for a hidden key is the '' it posts for a follow-up question the civil status does not ask: that blank is allowed.
  IF p_contact_number IS NULL OR p_civil_status IS NULL THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
        ('address_line_1', p_address_line_1 IS NOT NULL),
        ('address_line_2', p_address_line_2 IS NOT NULL),
        ('city', p_city IS NOT NULL),
        ('mode_of_transportation', p_mode_of_transportation IS NOT NULL),
        ('travel_time_to_detachment', p_travel_time_to_detachment IS NOT NULL),
        ('travel_time_home', p_travel_time_home IS NOT NULL),
        ('children_visit_frequency', p_children_visit_frequency IS NOT NULL
           AND NOT (v_civil NOT IN ('married', 'separated') AND btrim(p_children_visit_frequency, v_ws) = '')),
        ('spouse_visit_frequency', p_spouse_visit_frequency IS NOT NULL
           AND NOT (v_civil <> 'married' AND btrim(p_spouse_visit_frequency, v_ws) = ''))
    ) AS h(k, sent)
     WHERE h.sent AND v_cfg -> 'fields' -> h.k ->> 'status' = 'hidden'
  ) THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;

  -- an address key the report does not list as changed records the LOCKED row's value, never the posted copy: another filing may have saved a different address
  -- between this form's read and the row lock, and the check below reads the saved address back from the same row, so the two records must agree. Resolved BEFORE the
  -- Required check, so a street or city cleared since the form loaded is judged as the blank it is (the same refusal), not as the populated copy that is then dropped
  IF NOT 'address_line_1' = ANY (v_cf) THEN p_address_line_1 := v_emp.street; END IF;
  IF NOT 'address_line_2' = ANY (v_cf) THEN p_address_line_2 := v_emp.barangay; END IF;
  IF NOT 'city' = ANY (v_cf) THEN p_city := v_emp.city; END IF;

  SELECT t.k, COALESCE(NULLIF(v_cfg -> 'fields' -> t.k ->> 'label', ''), t.label) AS label INTO v_bad
    FROM (VALUES
        ('contact_number', btrim(COALESCE(p_contact_number, v_emp.contact_number), v_ws), true, 'required', 'Contact Number'),
        ('civil_status', btrim(COALESCE(p_civil_status, v_emp.civil_status), v_ws), true, 'required', 'Civil Status'),
        ('address_line_1', btrim(COALESCE(p_address_line_1, v_emp.street), v_ws), v_case IS NULL, 'required', 'Line 1'),
        ('address_line_2', btrim(COALESCE(p_address_line_2, v_emp.barangay), v_ws), v_case IS NULL, 'optional', 'Line 2'),
        ('city', btrim(COALESCE(p_city, v_emp.city), v_ws), v_case IS NULL, 'required', 'City'),
        ('mode_of_transportation', btrim(COALESCE(p_mode_of_transportation, v_emp.mode_of_transportation), v_ws), true, 'required', 'Mode of Transportation'),
        ('travel_time_to_detachment', btrim(COALESCE(p_travel_time_to_detachment, v_emp.travel_time_to_detachment), v_ws), true, 'required', 'Going to Detachment'),
        ('travel_time_home', btrim(COALESCE(p_travel_time_home, v_emp.travel_time_home), v_ws), true, 'required', 'Going back Home'),
        ('children_visit_frequency', btrim(COALESCE(p_children_visit_frequency, v_emp.children_visit_frequency), v_ws), v_civil IN ('married', 'separated'), 'required', 'Gaano kadalas nakikita ang mga anak?'),
        ('spouse_visit_frequency', btrim(COALESCE(p_spouse_visit_frequency, v_emp.spouse_visit_frequency), v_ws), v_civil = 'married', 'required', 'Gaano kadalas nakikita ang asawa?')
    ) AS t(k, answer, asked, dflt, label)
   WHERE t.asked AND COALESCE(t.answer, '') = ''
     AND COALESCE(v_cfg -> 'fields' -> t.k ->> 'status', t.dflt) = 'required'
   LIMIT 1;
  IF v_bad.k IS NOT NULL THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and fill in %.', v_bad.label;
  END IF;

  -- a value sent as NULL means "the form did not ask for this field" (hidden, or not on the form the guard saw): the LOCKED row's value stands, in the table and in the
  -- report, and the key is never listed as changed. The action never sends a stored value for such a field, so an admin edit committed after the form loaded is not
  -- overwritten or recorded stale. A field the form asked for is sent as text ('' = cleared), never NULL.
  IF p_contact_number            IS NULL THEN v_cf := array_remove(v_cf, 'contact_number');            p_contact_number            := v_emp.contact_number; END IF;
  IF p_civil_status              IS NULL THEN v_cf := array_remove(v_cf, 'civil_status');              p_civil_status              := v_emp.civil_status; END IF;
  IF p_address_line_1            IS NULL THEN v_cf := array_remove(v_cf, 'address_line_1');            p_address_line_1            := v_emp.street; END IF;
  IF p_address_line_2            IS NULL THEN v_cf := array_remove(v_cf, 'address_line_2');            p_address_line_2            := v_emp.barangay; END IF;
  IF p_city                      IS NULL THEN v_cf := array_remove(v_cf, 'city');                      p_city                      := v_emp.city; END IF;
  IF p_mode_of_transportation    IS NULL THEN v_cf := array_remove(v_cf, 'mode_of_transportation');    p_mode_of_transportation    := v_emp.mode_of_transportation; END IF;
  IF p_travel_time_to_detachment IS NULL THEN v_cf := array_remove(v_cf, 'travel_time_to_detachment'); p_travel_time_to_detachment := v_emp.travel_time_to_detachment; END IF;
  IF p_travel_time_home          IS NULL THEN v_cf := array_remove(v_cf, 'travel_time_home');          p_travel_time_home          := v_emp.travel_time_home; END IF;
  IF p_children_visit_frequency  IS NULL THEN v_cf := array_remove(v_cf, 'children_visit_frequency');  p_children_visit_frequency  := v_emp.children_visit_frequency; END IF;
  IF p_spouse_visit_frequency    IS NULL THEN v_cf := array_remove(v_cf, 'spouse_visit_frequency');    p_spouse_visit_frequency    := v_emp.spouse_visit_frequency; END IF;

  IF btrim(COALESCE(v_emp.contact_number, ''), v_ws) IS DISTINCT FROM btrim(COALESCE(p_contact_number, ''), v_ws) THEN
    IF NOT 'contact_number' = ANY (v_cf) THEN v_cf := v_cf || 'contact_number'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'contact_number'); END IF;
  IF btrim(COALESCE(v_emp.civil_status, ''), v_ws) IS DISTINCT FROM btrim(COALESCE(p_civil_status, ''), v_ws) THEN
    IF NOT 'civil_status' = ANY (v_cf) THEN v_cf := v_cf || 'civil_status'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'civil_status'); END IF;
  v_had := cardinality(v_cf) > 0;

  IF v_had THEN
    -- only the fields the report lists are written (the caller's, plus the two the locked row disagreed on), each from its own form value: never the
    -- rest of the form over an edit that committed between the form's read and this lock
    UPDATE public.employees
       SET contact_number            = CASE WHEN 'contact_number' = ANY (v_cf) THEN NULLIF(btrim(p_contact_number, v_ws), '') ELSE contact_number END,
           civil_status              = CASE WHEN 'civil_status' = ANY (v_cf) THEN NULLIF(btrim(p_civil_status, v_ws), '') ELSE civil_status END,
           street                    = CASE WHEN 'address_line_1' = ANY (v_cf) THEN NULLIF(btrim(p_address_line_1, v_ws), '') ELSE street END,
           barangay                  = CASE WHEN 'address_line_2' = ANY (v_cf) THEN NULLIF(btrim(p_address_line_2, v_ws), '') ELSE barangay END,
           city                      = CASE WHEN 'city' = ANY (v_cf) THEN NULLIF(btrim(p_city, v_ws), '') ELSE city END,
           mode_of_transportation    = CASE WHEN 'mode_of_transportation' = ANY (v_cf) THEN NULLIF(btrim(p_mode_of_transportation, v_ws), '') ELSE mode_of_transportation END,
           travel_time_to_detachment = CASE WHEN 'travel_time_to_detachment' = ANY (v_cf) THEN NULLIF(btrim(p_travel_time_to_detachment, v_ws), '') ELSE travel_time_to_detachment END,
           travel_time_home          = CASE WHEN 'travel_time_home' = ANY (v_cf) THEN NULLIF(btrim(p_travel_time_home, v_ws), '') ELSE travel_time_home END,
           children_visit_frequency  = CASE WHEN 'children_visit_frequency' = ANY (v_cf) THEN NULLIF(btrim(p_children_visit_frequency, v_ws), '') ELSE children_visit_frequency END,
           spouse_visit_frequency    = CASE WHEN 'spouse_visit_frequency' = ANY (v_cf) THEN NULLIF(btrim(p_spouse_visit_frequency, v_ws), '') ELSE spouse_visit_frequency END
     WHERE id = p_employee_id;
  END IF;

  INSERT INTO public.accessibility_reports (
    employee_id, submitted_by,
    contact_number, civil_status,
    address_line_1, address_line_2, city,
    mode_of_transportation,
    travel_time_to_detachment, travel_time_home,
    children_visit_frequency, spouse_visit_frequency,
    had_changes, changed_fields
  ) VALUES (
    p_employee_id, v_uid,
    NULLIF(btrim(p_contact_number, v_ws), ''),
    NULLIF(btrim(p_civil_status, v_ws), ''),
    NULLIF(btrim(p_address_line_1, v_ws), ''),
    NULLIF(btrim(p_address_line_2, v_ws), ''),
    NULLIF(btrim(p_city, v_ws), ''),
    NULLIF(btrim(p_mode_of_transportation, v_ws), ''),
    NULLIF(btrim(p_travel_time_to_detachment, v_ws), ''),
    NULLIF(btrim(p_travel_time_home, v_ws), ''),
    NULLIF(btrim(p_children_visit_frequency, v_ws), ''),
    NULLIF(btrim(p_spouse_visit_frequency, v_ws), ''),
    v_had,
    v_cf
  ) RETURNING id, submitted_at INTO v_id, v_at;

  -- F6: the check row, in the same transaction; v_emp still holds the address as it was when the row was locked (the "before" address)
  PERFORM public._aac_record_check(v_id, p_employee_id, v_emp.street, v_emp.barangay, v_emp.city, v_case, v_at, v_uid);

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 7. Actor eligibility and the supervisor decision functions (Task 3)
-- ---------------------------------------------------------------------------------------------------------------------
-- Every function below is SECURITY INVOKER with search_path '' and EXECUTE for service_role only (the server action calls them with the admin client and
-- passes the signed-in account as p_actor_user_id: no auth.uid() is read here). The decision writers return jsonb {ok, code, ...}; a refusal writes nothing.
--
-- LOCK ORDER of every supervisor decision (confirm, flag, unflag), all in _aac_lock_for_decision + the writer (F3, global order, never reversed):
--   1. pg_advisory_xact_lock_shared(hashtext('option_list'))
--   2. the actor's profiles row FOR SHARE (profiles BEFORE employees, like reset_profile_setup and link_account_to_employee, which lock a profile FOR NO KEY
--      UPDATE and then its holder employee rows FOR UPDATE: the opposite order would deadlock against them)
--   3. every employees row it needs, in ASCENDING id: the guard's row FOR NO KEY UPDATE, the actor's holder rows FOR SHARE (one single-row lock per id, in order)
--   4. the guard's current detachment's detachment_supervisors rows FOR SHARE
--      -- then the scope verdict (_aac_check_scope) is read in a NEW statement, so it sees exactly the rows locked above --
--   5. the guard's check rows FOR UPDATE, in seq order
--   6. the case row FOR UPDATE (flag inserts it, unflag locks it)
-- HR's writers (rule, hr_decide) take steps 1, 2 (the admin actor's profile, then the "still an active admin" verdict in a NEW statement), 3 (the guard's row
-- only), 5, 6.
-- The submit RPC takes step 1, then step 2 for the guard's own linked profiles (FOR NO KEY UPDATE, ascending id: its report INSERT updates them through
-- bump_last_accessibility, so a supervisor filing their own update and deciding on another guard's would otherwise cross the profile and the employee row), then
-- the guard's row (step 3), and re-reads the linked ids under that lock.

-- The portal's employee rule for a login (lib/auth.ts pickPrimaryOrLoneAlias; beyond12__caller_employee_id with an explicit actor): the row whose user_id is the
-- login wins; otherwise exactly one row holding the login in linked_user_ids; two or more alias rows = none.
CREATE OR REPLACE FUNCTION public._aac_actor_employee(p_actor uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  WITH m AS (
    SELECT e.id, (e.user_id = p_actor) AS is_primary
      FROM public.employees e
     WHERE p_actor IS NOT NULL AND (e.user_id = p_actor OR p_actor = ANY (e.linked_user_ids))
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM m WHERE is_primary) THEN (SELECT id FROM m WHERE is_primary ORDER BY id LIMIT 1)
    WHEN (SELECT count(*) FROM m) = 1 THEN (SELECT id FROM m)
    ELSE NULL
  END
$fn$;

-- The employee-side half of "who can check guard G" (R2-b): the checker employee is assigned to G's CURRENT detachment and is not G. The admin preview passes the
-- previewed supervisor's EMPLOYEE id here.
CREATE OR REPLACE FUNCTION public._aac_employee_can_check(p_checker_employee uuid, p_guard uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT COALESCE(p_checker_employee IS NOT NULL AND p_checker_employee IS DISTINCT FROM p_guard AND EXISTS (
    SELECT 1 FROM public.employees g
      JOIN public.detachment_supervisors ds ON ds.detachment_id = g.detachment_id AND ds.employee_id = p_checker_employee
     WHERE g.id = p_guard AND g.detachment_id IS NOT NULL), false)
$fn$;

-- The account-side half plus the employee half: ONE definition for the writes, the lists, the Home count and HR's routing.
--   not_allowed (no profile, not active, no supervisor role) · preview_only (admin tier: a previewer in the portal) · not_in_scope (no unique employee for the
--   login, the guard is gone, the guard has no detachment, or the actor's employee is not assigned to it) · own_update (the actor's employee is the guard, or
--   the login is one of the guard's) · ok.
CREATE OR REPLACE FUNCTION public._aac_check_scope(p_actor uuid, p_employee_id uuid) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = ''
AS $fn$
DECLARE
  v_p   record;
  v_g   record;
  v_emp uuid;
BEGIN
  SELECT p.status, p.roles INTO v_p FROM public.profiles p WHERE p.id = p_actor;
  IF NOT FOUND OR v_p.status IS DISTINCT FROM 'active' OR NOT ('supervisor' = ANY (COALESCE(v_p.roles, '{}'::text[]))) THEN
    RETURN 'not_allowed';
  END IF;
  IF public.has_admin_tier_role(v_p.roles) THEN
    RETURN 'preview_only';
  END IF;
  SELECT e.user_id, e.linked_user_ids, e.detachment_id INTO v_g FROM public.employees e WHERE e.id = p_employee_id;
  IF NOT FOUND THEN
    RETURN 'not_in_scope';
  END IF;
  v_emp := public._aac_actor_employee(p_actor);
  IF v_emp IS NULL THEN
    RETURN 'not_in_scope';
  END IF;
  IF v_emp = p_employee_id OR p_actor = v_g.user_id OR p_actor = ANY (COALESCE(v_g.linked_user_ids, '{}'::uuid[])) THEN
    RETURN 'own_update';
  END IF;
  IF v_g.detachment_id IS NULL OR NOT public._aac_employee_can_check(v_emp, p_employee_id) THEN
    RETURN 'not_in_scope';
  END IF;
  RETURN 'ok';
END
$fn$;

-- Is there ANY account that can check this guard? (HR routing and the list.) Candidates are the logins of the employees assigned to the guard's detachment.
CREATE OR REPLACE FUNCTION public._aac_has_checker(p_employee_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM public.employees g
      JOIN public.detachment_supervisors ds ON ds.detachment_id = g.detachment_id
      JOIN public.employees h ON h.id = ds.employee_id
      JOIN public.profiles p ON p.id = h.user_id OR p.id = ANY (h.linked_user_ids)
     WHERE g.id = p_employee_id AND g.detachment_id IS NOT NULL
       AND public._aac_check_scope(p.id, p_employee_id) = 'ok')
$fn$;

-- Any ACTIVE admin-tier account (owner decision 2026-12-05: HR = anyone in admin; no section / classification test).
CREATE OR REPLACE FUNCTION public._aac_actor_is_admin(p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT COALESCE((SELECT p.status = 'active' AND public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = p_actor), false)
$fn$;

-- The canonical city label (option list label, else alias), READ-ONLY (never the inserting _option_list_resolve). NULL = not a listed city.
CREATE OR REPLACE FUNCTION public._aac_city_canon(p_city text) RETURNS text
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT COALESCE(
    (SELECT v.label FROM public.option_list_values v WHERE v.list_key = 'city' AND lower(v.label) = lower(c.t) LIMIT 1),
    (SELECT o.label FROM public.option_list_aliases al JOIN public.option_list_values o ON o.id = al.option_id
      WHERE al.list_key = 'city' AND al.alias_norm = lower(c.t) LIMIT 1))
  FROM (SELECT public._aac_clean(p_city) AS t) c
  WHERE c.t IS NOT NULL
$fn$;

-- A typed address from HR: cleaned, street required (<= 200), barangay <= 100, city must be a listed city (canonical label returned). No control characters.
CREATE OR REPLACE FUNCTION public._aac_typed_address(p_street text, p_barangay text, p_city text) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = ''
AS $fn$
DECLARE
  v_s text := public._aac_clean(p_street);
  v_b text := public._aac_clean(p_barangay);
  v_c text := public._aac_city_canon(p_city);
BEGIN
  IF v_s IS NULL OR char_length(v_s) > 200 OR char_length(COALESCE(v_b, '')) > 100
     OR v_s ~ '[\x01-\x1f\x7f-\x9f]' OR COALESCE(v_b, '') ~ '[\x01-\x1f\x7f-\x9f]' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_input');
  END IF;
  IF v_c IS NULL OR char_length(v_c) > 100 OR v_c ~ '[\x01-\x1f\x7f-\x9f]' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_city');
  END IF;
  RETURN jsonb_build_object('ok', true, 'street', v_s, 'barangay', v_b, 'city', v_c);
END
$fn$;

-- Write an address on the guard's employees row (the row is ALREADY locked by the caller) and return what was saved (RETURNING, after the city canon trigger).
-- A real change clears the home pin; the same address keeps it: the exact CASE form of F5's decide (20270117100100).
CREATE OR REPLACE FUNCTION public._aac_set_address(p_employee_id uuid, p_street text, p_barangay text, p_city text,
  OUT o_street text, OUT o_barangay text, OUT o_city text)
LANGUAGE plpgsql SET search_path = ''
AS $fn$
BEGIN
  UPDATE public.employees e
     SET street = p_street, barangay = p_barangay, city = p_city,
         latitude          = CASE WHEN (public._aac_clean(e.street) IS DISTINCT FROM public._aac_clean(p_street) OR public._aac_clean(e.barangay) IS DISTINCT FROM public._aac_clean(p_barangay) OR public._aac_clean(e.city) IS DISTINCT FROM public._aac_clean(p_city)) THEN NULL ELSE e.latitude END,
         longitude         = CASE WHEN (public._aac_clean(e.street) IS DISTINCT FROM public._aac_clean(p_street) OR public._aac_clean(e.barangay) IS DISTINCT FROM public._aac_clean(p_barangay) OR public._aac_clean(e.city) IS DISTINCT FROM public._aac_clean(p_city)) THEN NULL ELSE e.longitude END,
         geocode_precision = CASE WHEN (public._aac_clean(e.street) IS DISTINCT FROM public._aac_clean(p_street) OR public._aac_clean(e.barangay) IS DISTINCT FROM public._aac_clean(p_barangay) OR public._aac_clean(e.city) IS DISTINCT FROM public._aac_clean(p_city)) THEN NULL ELSE e.geocode_precision END,
         geocoded_at       = CASE WHEN (public._aac_clean(e.street) IS DISTINCT FROM public._aac_clean(p_street) OR public._aac_clean(e.barangay) IS DISTINCT FROM public._aac_clean(p_barangay) OR public._aac_clean(e.city) IS DISTINCT FROM public._aac_clean(p_city)) THEN NULL ELSE e.geocoded_at END
   WHERE e.id = p_employee_id
  RETURNING e.street, e.barangay, e.city INTO o_street, o_barangay, o_city;
END
$fn$;

-- R2-c recipients: the distinct logins among the guard's user_id + linked_user_ids that EXIST (profiles.id is the auth.users id: service_role has no SELECT on
-- auth.users itself) and are held by no OTHER employee row (the one-holder rule), so the notifications FK can never roll a decision back and no other guard
-- reads the reason. Dead or shared ids are skipped.
CREATE OR REPLACE FUNCTION public._aac_guard_recipients(p_employee_id uuid) RETURNS uuid[]
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT COALESCE(array_agg(DISTINCT c.uid), '{}'::uuid[])
    FROM (SELECT unnest(ARRAY[e.user_id] || COALESCE(e.linked_user_ids, '{}'::uuid[])) AS uid FROM public.employees e WHERE e.id = p_employee_id) c
    JOIN public.profiles p ON p.id = c.uid
   WHERE c.uid IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.employees o WHERE o.id <> p_employee_id AND (o.user_id = c.uid OR c.uid = ANY (o.linked_user_ids)))
$fn$;

-- One in-app row per recipient. Payload = {event_id, outcome, reason, submitted_on}: no address, never the private note.
CREATE OR REPLACE FUNCTION public._aac_notify_guard(p_recipients uuid[], p_kind text, p_event bigint, p_outcome text, p_reason text, p_submitted_at timestamptz) RETURNS void
LANGUAGE sql SET search_path = ''
AS $fn$
  INSERT INTO public.notifications (recipient_id, kind, payload)
  SELECT r, p_kind, jsonb_build_object('event_id', p_event, 'outcome', p_outcome, 'reason', p_reason,
                                       'submitted_on', to_char(p_submitted_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD'))
    FROM unnest(COALESCE(p_recipients, '{}'::uuid[])) r
$fn$;

-- The audit_log row of a decision (the F5 pattern, 20270117100100): metadata holds ids and codes only, never an address or the private note.
CREATE OR REPLACE FUNCTION public._aac_audit(p_actor uuid, p_role text, p_action text, p_report_id uuid, p_meta jsonb) RETURNS void
LANGUAGE sql SET search_path = ''
AS $fn$
  INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  VALUES (clock_timestamp(), p_actor, (SELECT p.email FROM public.profiles p WHERE p.id = p_actor), p_role, p_action, 'accessibility_reports', p_report_id::text,
          NULL, NULL, p_meta)
$fn$;

-- The lock protocol of a supervisor decision (steps 1-4 above) and the scope verdict, read in a NEW statement after the locks. Returns the _aac_check_scope
-- verdict, or 'not_found' when the guard's row is gone. A holder-row set that changed between the read and the locks refuses (not_in_scope).
CREATE OR REPLACE FUNCTION public._aac_lock_for_decision(p_actor uuid, p_guard uuid) RETURNS text
LANGUAGE plpgsql SET search_path = '' SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_ids  uuid[];
  v_ids2 uuid[];
  v_id   uuid;
  v_det  uuid;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));                                                               -- 1
  PERFORM 1 FROM public.profiles p WHERE p.id = p_actor FOR SHARE;                                                              -- 2 (before every employees row)

  SELECT array_agg(x.id ORDER BY x.id) INTO v_ids
    FROM (SELECT p_guard AS id UNION SELECT h.id FROM public.employees h WHERE h.user_id = p_actor OR p_actor = ANY (h.linked_user_ids)) x;
  FOREACH v_id IN ARRAY v_ids LOOP                                                                                              -- 3 (ascending id)
    IF v_id = p_guard THEN
      PERFORM 1 FROM public.employees e WHERE e.id = v_id FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
    ELSE
      PERFORM 1 FROM public.employees e WHERE e.id = v_id FOR SHARE;
    END IF;
  END LOOP;
  SELECT array_agg(x.id ORDER BY x.id) INTO v_ids2
    FROM (SELECT p_guard AS id UNION SELECT h.id FROM public.employees h WHERE h.user_id = p_actor OR p_actor = ANY (h.linked_user_ids)) x;
  IF v_ids2 IS DISTINCT FROM v_ids THEN
    RETURN 'not_in_scope';
  END IF;

  SELECT e.detachment_id INTO v_det FROM public.employees e WHERE e.id = p_guard;
  IF v_det IS NOT NULL THEN
    PERFORM 1 FROM public.detachment_supervisors ds WHERE ds.detachment_id = v_det ORDER BY ds.id FOR SHARE;                     -- 4
  END IF;

  RETURN public._aac_check_scope(p_actor, p_guard);
END
$fn$;

-- CONFIRM: the supervisor saw the address and it is right. waiting, newest, no open case.
CREATE OR REPLACE FUNCTION public.accessibility_address_confirm(p_check_id uuid, p_expected_version integer, p_actor_user_id uuid, p_how text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_emp   uuid;
  v_live  timestamptz;
  v_scope text;
  v_c     public.accessibility_address_checks;
  v_actor_emp uuid;
  v_event bigint;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  SELECT c.employee_id INTO v_emp FROM public.accessibility_address_checks c WHERE c.report_id = p_check_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  SELECT s.live_since INTO v_live FROM public.accessibility_address_check_settings s WHERE s.id;
  IF v_live IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_live');
  END IF;
  IF p_how IS NULL OR p_how NOT IN ('knows_area', 'interviewed') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_input');
  END IF;

  v_scope := public._aac_lock_for_decision(p_actor_user_id, v_emp);
  IF v_scope <> 'ok' THEN
    RETURN jsonb_build_object('ok', false, 'code', v_scope);
  END IF;
  PERFORM 1 FROM public.accessibility_address_checks c WHERE c.employee_id = v_emp ORDER BY c.seq FOR UPDATE;                  -- 5
  SELECT * INTO v_c FROM public.accessibility_address_checks c WHERE c.report_id = p_check_id;

  IF v_c.decision_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_decision');
  END IF;
  IF v_c.status <> 'waiting' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_status');
  END IF;
  IF EXISTS (SELECT 1 FROM public.accessibility_address_checks n WHERE n.employee_id = v_emp AND n.seq > v_c.seq AND n.status <> 'case_open') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_newest');
  END IF;
  IF EXISTS (SELECT 1 FROM public.accessibility_address_cases k WHERE k.employee_id = v_emp AND k.status = 'open') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'case_open');
  END IF;

  v_actor_emp := public._aac_actor_employee(p_actor_user_id);
  UPDATE public.accessibility_address_checks
     SET status = 'confirmed', decided_by = p_actor_user_id, decided_by_employee = v_actor_emp, decided_at = now(),
         how_checked = p_how, decision_version = decision_version + 1
   WHERE report_id = p_check_id;
  INSERT INTO public.accessibility_address_confirmed (employee_id, street, barangay, city, source, source_check, confirmed_by, confirmed_at)
  VALUES (v_emp, v_c.sent_street, v_c.sent_barangay, v_c.sent_city, 'supervisor', p_check_id, p_actor_user_id, now())
  ON CONFLICT (employee_id) DO UPDATE
     SET street = EXCLUDED.street, barangay = EXCLUDED.barangay, city = EXCLUDED.city, source = EXCLUDED.source,
         source_check = EXCLUDED.source_check, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at;
  INSERT INTO public.accessibility_address_check_events (employee_id, check_id, event, actor, detail)
  VALUES (v_emp, p_check_id, 'confirmed', p_actor_user_id, jsonb_build_object('how', p_how)) RETURNING id INTO v_event;
  PERFORM public._aac_audit(p_actor_user_id, 'supervisor', 'accessibility.address_confirm', p_check_id,
                            jsonb_build_object('checkId', p_check_id, 'employeeId', v_emp, 'how', p_how, 'eventId', v_event));
  RETURN jsonb_build_object('ok', true, 'code', 'ok', 'version', v_c.decision_version + 1);
END
$fn$;

-- FLAG: the supervisor doubts the address. waiting, or confirmed by the same deciding employee (reflag); newest; no open case. The previous address (the
-- chain target) is put back at once when the guard's address is still the one the update sent; an open HR case is created; the guard is told in the same
-- transaction.
CREATE OR REPLACE FUNCTION public.accessibility_address_flag(p_check_id uuid, p_expected_version integer, p_actor_user_id uuid, p_reason text, p_how text, p_note text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_emp     uuid;
  v_live    timestamptz;
  v_scope   text;
  v_c       public.accessibility_address_checks;
  v_actor_emp uuid;
  v_note    text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_kind    text;
  v_cs text; v_cb text; v_cc text;
  v_outcome text;
  v_saved   record;
  v_rs text; v_rb text; v_rc text;
  v_case    uuid;
  v_event   bigint;
  v_rcpt    uuid[];
  v_cleared integer := 0;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  SELECT c.employee_id INTO v_emp FROM public.accessibility_address_checks c WHERE c.report_id = p_check_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  SELECT s.live_since INTO v_live FROM public.accessibility_address_check_settings s WHERE s.id;
  IF v_live IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_live');
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('wrong_address', 'looks_fake', 'could_not_explain', 'other')
     OR p_how IS NULL OR p_how NOT IN ('knows_area', 'interviewed')
     OR char_length(COALESCE(v_note, '')) > 500 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_input');
  END IF;

  v_scope := public._aac_lock_for_decision(p_actor_user_id, v_emp);
  IF v_scope <> 'ok' THEN
    RETURN jsonb_build_object('ok', false, 'code', v_scope);
  END IF;
  PERFORM 1 FROM public.accessibility_address_checks c WHERE c.employee_id = v_emp ORDER BY c.seq FOR UPDATE;                  -- 5
  SELECT * INTO v_c FROM public.accessibility_address_checks c WHERE c.report_id = p_check_id;
  v_actor_emp := public._aac_actor_employee(p_actor_user_id);

  IF v_c.decision_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_decision');
  END IF;
  IF v_c.status = 'waiting' THEN
    v_kind := 'flagged';
  ELSIF v_c.status = 'confirmed' THEN
    IF v_actor_emp IS NULL OR v_c.decided_by_employee IS DISTINCT FROM v_actor_emp THEN
      RETURN jsonb_build_object('ok', false, 'code', 'not_decider');
    END IF;
    v_kind := 'reflagged';
  ELSE
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_status');
  END IF;
  IF EXISTS (SELECT 1 FROM public.accessibility_address_checks n WHERE n.employee_id = v_emp AND n.seq > v_c.seq AND n.status <> 'case_open') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_newest');
  END IF;
  IF EXISTS (SELECT 1 FROM public.accessibility_address_cases k WHERE k.employee_id = v_emp AND k.status = 'open') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'case_open');
  END IF;

  -- the restore target is the chain's start (the address before the first update of the unchecked run); what happens to it depends on the address NOW
  SELECT e.street, e.barangay, e.city INTO v_cs, v_cb, v_cc FROM public.employees e WHERE e.id = v_emp;
  v_rs := v_c.chain_before_street; v_rb := v_c.chain_before_barangay; v_rc := v_c.chain_before_city;
  IF (public._aac_clean(v_rs) IS NULL AND public._aac_clean(v_rb) IS NULL AND public._aac_clean(v_rc) IS NULL)
     OR public._aac_same(v_rs, v_rb, v_rc, v_c.sent_street, v_c.sent_barangay, v_c.sent_city) THEN
    v_outcome := 'disputed';
  ELSIF public._aac_same(v_cs, v_cb, v_cc, v_c.sent_street, v_c.sent_barangay, v_c.sent_city) THEN
    v_outcome := 'restored';
    SELECT * INTO v_saved FROM public._aac_set_address(v_emp, v_rs, v_rb, v_rc);
    v_rs := v_saved.o_street; v_rb := v_saved.o_barangay; v_rc := v_saved.o_city;
  ELSE
    v_outcome := 'changed_since';
  END IF;

  INSERT INTO public.accessibility_address_cases
    (employee_id, check_id, opened_by, restored_street, restored_barangay, restored_city, flagged_street, flagged_barangay, flagged_city,
     restore_outcome, restored_never_checked, status)
  VALUES (v_emp, p_check_id, p_actor_user_id, v_rs, v_rb, v_rc, v_c.sent_street, v_c.sent_barangay, v_c.sent_city,
          v_outcome, NOT v_c.chain_before_confirmed, 'open')
  RETURNING id INTO v_case;

  UPDATE public.accessibility_address_checks
     SET status = 'flagged', decided_by = p_actor_user_id, decided_by_employee = v_actor_emp, decided_at = now(),
         how_checked = p_how, flag_reason = p_reason, flag_note = v_note, decision_version = decision_version + 1
   WHERE report_id = p_check_id;
  -- a flagged address is no longer a confirmed one (a re-send of it must be checked again, never carried)
  DELETE FROM public.accessibility_address_confirmed f WHERE f.employee_id = v_emp AND f.source_check = p_check_id;
  GET DIAGNOSTICS v_cleared = ROW_COUNT;

  v_rcpt := public._aac_guard_recipients(v_emp);
  INSERT INTO public.accessibility_address_check_events (employee_id, check_id, case_id, event, actor, detail)
  VALUES (v_emp, p_check_id, v_case, v_kind, p_actor_user_id,
          jsonb_build_object('outcome', v_outcome, 'reason', p_reason, 'how', p_how, 'notice_recipients', cardinality(v_rcpt), 'confirmed_cleared', v_cleared > 0))
  RETURNING id INTO v_event;
  PERFORM public._aac_audit(p_actor_user_id, 'supervisor', 'accessibility.address_flag', p_check_id,
                            jsonb_build_object('checkId', p_check_id, 'caseId', v_case, 'employeeId', v_emp, 'outcome', v_outcome, 'reason', p_reason,
                                               'how', p_how, 'eventId', v_event));
  PERFORM public._aac_notify_guard(v_rcpt, 'accessibility_address_flagged', v_event, v_outcome, p_reason, v_c.submitted_at);
  RETURN jsonb_build_object('ok', true, 'code', 'ok', 'case_id', v_case, 'restore_outcome', v_outcome, 'version', v_c.decision_version + 1);
END
$fn$;

-- UNFLAG: the deciding supervisor withdraws a flag. Bound to the CASE id and the check's version, so a stale withdraw can never close a later case.
CREATE OR REPLACE FUNCTION public.accessibility_address_unflag(p_case_id uuid, p_expected_version integer, p_actor_user_id uuid, p_how text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_emp     uuid;
  v_live    timestamptz;
  v_scope   text;
  v_case    public.accessibility_address_cases;
  v_c       public.accessibility_address_checks;
  v_actor_emp uuid;
  v_cs text; v_cb text; v_cc text;
  v_saved   record;
  v_back    boolean := false;
  v_conf    boolean := false;
  v_event   bigint;
  v_rcpt    uuid[];
BEGIN
  IF p_actor_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  SELECT k.employee_id INTO v_emp FROM public.accessibility_address_cases k WHERE k.id = p_case_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  SELECT s.live_since INTO v_live FROM public.accessibility_address_check_settings s WHERE s.id;
  IF v_live IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_live');
  END IF;
  IF p_how IS NULL OR p_how NOT IN ('knows_area', 'interviewed') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_input');
  END IF;

  v_scope := public._aac_lock_for_decision(p_actor_user_id, v_emp);
  IF v_scope <> 'ok' THEN
    RETURN jsonb_build_object('ok', false, 'code', v_scope);
  END IF;
  PERFORM 1 FROM public.accessibility_address_checks c WHERE c.employee_id = v_emp ORDER BY c.seq FOR UPDATE;                  -- 5
  SELECT * INTO v_case FROM public.accessibility_address_cases k WHERE k.id = p_case_id FOR UPDATE;                            -- 6
  IF v_case.status = 'ruled' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_status');
  ELSIF v_case.status <> 'open' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_case');
  END IF;
  SELECT * INTO v_c FROM public.accessibility_address_checks c WHERE c.report_id = v_case.check_id;
  v_actor_emp := public._aac_actor_employee(p_actor_user_id);
  IF v_c.status <> 'flagged' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_status');
  END IF;
  IF v_actor_emp IS NULL OR v_c.decided_by_employee IS DISTINCT FROM v_actor_emp THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_decider');
  END IF;
  IF v_c.decision_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_decision');
  END IF;

  SELECT e.street, e.barangay, e.city INTO v_cs, v_cb, v_cc FROM public.employees e WHERE e.id = v_emp;
  IF v_case.restore_outcome = 'restored'
     AND public._aac_same(v_cs, v_cb, v_cc, v_case.restored_street, v_case.restored_barangay, v_case.restored_city) THEN
    -- the address is still the restored one: put the guard's sent address back
    SELECT * INTO v_saved FROM public._aac_set_address(v_emp, v_c.sent_street, v_c.sent_barangay, v_c.sent_city);
    v_cs := v_saved.o_street; v_cb := v_saved.o_barangay; v_cc := v_saved.o_city;
    v_back := true;
  END IF;
  IF public._aac_same(v_cs, v_cb, v_cc, v_c.sent_street, v_c.sent_barangay, v_c.sent_city) THEN
    INSERT INTO public.accessibility_address_confirmed (employee_id, street, barangay, city, source, source_check, confirmed_by, confirmed_at)
    VALUES (v_emp, v_cs, v_cb, v_cc, 'supervisor', v_c.report_id, p_actor_user_id, now())
    ON CONFLICT (employee_id) DO UPDATE
       SET street = EXCLUDED.street, barangay = EXCLUDED.barangay, city = EXCLUDED.city, source = EXCLUDED.source,
           source_check = EXCLUDED.source_check, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at;
    v_conf := true;
  END IF;

  UPDATE public.accessibility_address_cases SET status = 'withdrawn' WHERE id = p_case_id;
  UPDATE public.accessibility_address_checks
     SET status = 'confirmed', decided_by = p_actor_user_id, decided_by_employee = v_actor_emp, decided_at = now(),
         how_checked = p_how, decision_version = decision_version + 1
   WHERE report_id = v_c.report_id;

  v_rcpt := public._aac_guard_recipients(v_emp);
  INSERT INTO public.accessibility_address_check_events (employee_id, check_id, case_id, event, actor, detail)
  VALUES (v_emp, v_c.report_id, p_case_id, 'unflagged', p_actor_user_id,
          jsonb_build_object('how', p_how, 'sent_put_back', v_back, 'confirmed_updated', v_conf, 'notice_recipients', cardinality(v_rcpt)))
  RETURNING id INTO v_event;
  PERFORM public._aac_audit(p_actor_user_id, 'supervisor', 'accessibility.address_unflag', v_c.report_id,
                            jsonb_build_object('checkId', v_c.report_id, 'caseId', p_case_id, 'employeeId', v_emp, 'how', p_how, 'eventId', v_event));
  PERFORM public._aac_notify_guard(v_rcpt, 'accessibility_address_flag_withdrawn', v_event, 'withdrawn', NULL, v_c.submitted_at);
  RETURN jsonb_build_object('ok', true, 'code', 'ok', 'version', v_c.decision_version + 1, 'sent_put_back', v_back);
END
$fn$;

COMMENT ON FUNCTION public.accessibility_address_flag(uuid, integer, uuid, text, text, text) IS
  'F6: a supervisor flags a guard address update. Returns jsonb {ok, code, case_id, restore_outcome, version}. Codes: ok, not_found, not_live, not_allowed, preview_only, not_in_scope, own_update, stale_decision, not_decider, wrong_status, not_newest, case_open, bad_input. Lock order: option_list advisory (shared), employees rows in id order (guard NO KEY UPDATE, actor holders SHARE), detachment_supervisors SHARE, actor profile SHARE, the guard''s checks, the case. SECURITY INVOKER, service role only.';

-- Privileges: service role only, restated for every function above ---------------------------------------------------------
REVOKE ALL ON FUNCTION public._aac_actor_employee(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_employee_can_check(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_check_scope(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_has_checker(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_actor_is_admin(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_city_canon(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_typed_address(text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_set_address(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_guard_recipients(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_notify_guard(uuid[], text, bigint, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_audit(uuid, text, text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_lock_for_decision(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_address_confirm(uuid, integer, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_address_flag(uuid, integer, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_address_unflag(uuid, integer, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._aac_actor_employee(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_employee_can_check(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_check_scope(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_has_checker(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_actor_is_admin(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_city_canon(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_typed_address(text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_set_address(uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_guard_recipients(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_notify_guard(uuid[], text, bigint, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_audit(uuid, text, text, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_lock_for_decision(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_address_confirm(uuid, integer, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_address_flag(uuid, integer, uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_address_unflag(uuid, integer, uuid, text) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 8. HR functions (Task 4). HR = any ACTIVE admin-tier account (owner decision 2026-12-05): _aac_actor_is_admin (section 7) is the whole gate, no section or
--    classification test. Lock order (a subset of section 7's): 1. option_list advisory (shared), 2. the admin actor's profiles row FOR SHARE (the
--    "active admin" verdict is read again in a NEW statement after it, so a deactivation that committed while the writer waited is seen), 3. the guard's employees row
--    FOR NO KEY UPDATE, 5. the guard's check rows FOR UPDATE in seq order, 6. the case row FOR UPDATE. Both refuse own_update: an admin never rules on a guard whose
--    login (user_id or linked_user_ids) the admin holds.
-- ---------------------------------------------------------------------------------------------------------------------

-- admin-tier-ok: accessibility_address_rule — the 'admin' literal is only the audit_log actor_role label; the gate is _aac_actor_is_admin (has_admin_tier_role)
-- admin-tier-ok: accessibility_address_hr_decide — the 'admin' literal is only the audit_log actor_role label; the gate is _aac_actor_is_admin (has_admin_tier_role)
-- RULE on an open case. The expected CURRENT address is three separate arguments compared field by field (cleaned, case-sensitive: F5's decide); any difference
-- is 'stale'. The action matrix is enforced here: outcome disputed -> address_correct | typed; otherwise keep_old (refused 'bad_ruling' when the restore target
-- is blank) | accept_flagged | typed. Everything - the address, the case, the check, the confirmed row, the event, the audit row, the guard's notice and the
-- flagging supervisor's notice - commits or rolls back together.
CREATE OR REPLACE FUNCTION public.accessibility_address_rule(
  p_case_id uuid, p_actor_user_id uuid, p_ruling text,
  p_expected_street text, p_expected_barangay text, p_expected_city text,
  p_street text, p_barangay text, p_city text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_emp   uuid;
  v_case  public.accessibility_address_cases;
  v_c     public.accessibility_address_checks;
  v_cs text; v_cb text; v_cc text;
  v_ws text; v_wb text; v_wc text;
  v_saved record;
  v_typed jsonb;
  v_event bigint;
  v_rcpt  uuid[];
  v_det   uuid;
  v_own   boolean;
  v_flagger boolean := false;
BEGIN
  IF NOT public._aac_actor_is_admin(p_actor_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  SELECT k.employee_id INTO v_emp FROM public.accessibility_address_cases k WHERE k.id = p_case_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));                                                               -- 1
  PERFORM 1 FROM public.profiles p WHERE p.id = p_actor_user_id FOR SHARE;                                                     -- 2
  IF NOT public._aac_actor_is_admin(p_actor_user_id) THEN                                                                       -- read again, in a new statement
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  SELECT e.detachment_id, (e.user_id = p_actor_user_id OR p_actor_user_id = ANY (COALESCE(e.linked_user_ids, '{}'::uuid[])))
    INTO v_det, v_own FROM public.employees e WHERE e.id = v_emp FOR NO KEY UPDATE;                                            -- 3
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  IF v_own THEN
    RETURN jsonb_build_object('ok', false, 'code', 'own_update');
  END IF;
  PERFORM 1 FROM public.accessibility_address_checks c WHERE c.employee_id = v_emp ORDER BY c.seq FOR UPDATE;                  -- 5
  SELECT * INTO v_case FROM public.accessibility_address_cases k WHERE k.id = p_case_id FOR UPDATE;                            -- 6
  IF v_case.status <> 'open' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_status');
  END IF;
  SELECT * INTO v_c FROM public.accessibility_address_checks c WHERE c.report_id = v_case.check_id;

  IF v_case.restore_outcome = 'disputed' THEN
    IF p_ruling IS NULL OR p_ruling NOT IN ('address_correct', 'typed') THEN
      RETURN jsonb_build_object('ok', false, 'code', 'bad_ruling');
    END IF;
  ELSE
    IF p_ruling IS NULL OR p_ruling NOT IN ('keep_old', 'accept_flagged', 'typed') THEN
      RETURN jsonb_build_object('ok', false, 'code', 'bad_ruling');
    END IF;
    IF p_ruling = 'keep_old' AND public._aac_clean(v_case.restored_street) IS NULL AND public._aac_clean(v_case.restored_barangay) IS NULL
       AND public._aac_clean(v_case.restored_city) IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'bad_ruling');
    END IF;
  END IF;
  IF p_ruling = 'typed' THEN
    v_typed := public._aac_typed_address(p_street, p_barangay, p_city);
    IF NOT (v_typed ->> 'ok')::boolean THEN
      RETURN jsonb_build_object('ok', false, 'code', v_typed ->> 'code');
    END IF;
  END IF;

  SELECT e.street, e.barangay, e.city INTO v_cs, v_cb, v_cc FROM public.employees e WHERE e.id = v_emp;
  IF public._aac_clean(v_cs) IS DISTINCT FROM public._aac_clean(p_expected_street)
     OR public._aac_clean(v_cb) IS DISTINCT FROM public._aac_clean(p_expected_barangay)
     OR public._aac_clean(v_cc) IS DISTINCT FROM public._aac_clean(p_expected_city) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale');
  END IF;

  IF p_ruling <> 'address_correct' THEN
    IF p_ruling = 'keep_old' THEN
      v_ws := v_case.restored_street; v_wb := v_case.restored_barangay; v_wc := v_case.restored_city;
    ELSIF p_ruling = 'accept_flagged' THEN
      v_ws := v_case.flagged_street; v_wb := v_case.flagged_barangay; v_wc := v_case.flagged_city;
    ELSE
      v_ws := v_typed ->> 'street'; v_wb := v_typed ->> 'barangay'; v_wc := v_typed ->> 'city';
    END IF;
    SELECT * INTO v_saved FROM public._aac_set_address(v_emp, v_ws, v_wb, v_wc);
    v_cs := v_saved.o_street; v_cb := v_saved.o_barangay; v_cc := v_saved.o_city;
  END IF;

  UPDATE public.accessibility_address_cases
     SET status = 'ruled', ruling = p_ruling, ruled_by = p_actor_user_id, ruled_at = now(), ruled_street = v_cs, ruled_barangay = v_cb, ruled_city = v_cc
   WHERE id = p_case_id;
  UPDATE public.accessibility_address_checks SET status = 'hr_ruled', decision_version = decision_version + 1 WHERE report_id = v_case.check_id;
  INSERT INTO public.accessibility_address_confirmed (employee_id, street, barangay, city, source, source_check, confirmed_by, confirmed_at)
  VALUES (v_emp, v_cs, v_cb, v_cc, 'hr', v_case.check_id, p_actor_user_id, now())
  ON CONFLICT (employee_id) DO UPDATE
     SET street = EXCLUDED.street, barangay = EXCLUDED.barangay, city = EXCLUDED.city, source = EXCLUDED.source,
         source_check = EXCLUDED.source_check, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at;

  v_rcpt := public._aac_guard_recipients(v_emp);
  -- the flagging supervisor's notice (F5): only when that account still exists, so it can never block a ruling
  v_flagger := v_case.opened_by IS NOT NULL AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_case.opened_by);
  INSERT INTO public.accessibility_address_check_events (employee_id, check_id, case_id, event, actor, detail)
  VALUES (v_emp, v_case.check_id, p_case_id, 'ruled', p_actor_user_id,
          jsonb_build_object('ruling', p_ruling, 'outcome', v_case.restore_outcome, 'notice_recipients', cardinality(v_rcpt), 'flagger_notified', v_flagger))
  RETURNING id INTO v_event;
  PERFORM public._aac_audit(p_actor_user_id, 'admin', 'accessibility.address_rule', v_case.check_id,
                            jsonb_build_object('checkId', v_case.check_id, 'caseId', p_case_id, 'employeeId', v_emp, 'ruling', p_ruling, 'eventId', v_event));
  PERFORM public._aac_notify_guard(v_rcpt, 'accessibility_address_ruled', v_event, p_ruling, v_c.flag_reason, v_c.submitted_at);
  IF v_flagger THEN
    INSERT INTO public.supervisor_notifications (recipient_user_id, kind, priority, detachment_id, title, body, payload)
    VALUES (v_case.opened_by, 'accessibility_address_ruled_supervisor', 'low',
            -- the detachment only while the flagger can still check this guard (the guard may have been transferred since): the inbox shows its name
            CASE WHEN public._aac_check_scope(v_case.opened_by, v_emp) = 'ok' THEN v_det END,
            'HR reviewed an address you flagged', 'HR finished reviewing a guard address you flagged. No action is needed from you.',
            jsonb_build_object('event_id', v_event));
  END IF;
  RETURN jsonb_build_object('ok', true, 'code', 'ok', 'ruling', p_ruling,
                            'saved', jsonb_build_object('street', v_cs, 'barangay', v_cb, 'city', v_cc));
END
$fn$;

-- HR DECIDE on a check no supervisor handled (overdue, or no eligible checker; refused not_needs_hr otherwise): the newest waiting check, no open case. confirm -> confirmed (how hr);
-- keep_old (address := the chain's restore target, refused when it is blank or the same as the sent address) or typed insert an already-RULED case, so the
-- history has one shape. Same stale / matrix / admin rules; works while live_since is NULL (HR's side is live from PR 1).
CREATE OR REPLACE FUNCTION public.accessibility_address_hr_decide(
  p_check_id uuid, p_expected_version integer, p_actor_user_id uuid, p_ruling text,
  p_expected_street text, p_expected_barangay text, p_expected_city text,
  p_street text, p_barangay text, p_city text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_emp   uuid;
  v_c     public.accessibility_address_checks;
  v_actor_emp uuid;
  v_cs text; v_cb text; v_cc text;
  v_ws text; v_wb text; v_wc text;
  v_ts text; v_tb text; v_tc text;
  v_saved record;
  v_typed jsonb;
  v_outcome text;
  v_case  uuid;
  v_event bigint;
  v_rcpt  uuid[];
  v_own   boolean;
  v_live  timestamptz;
BEGIN
  IF NOT public._aac_actor_is_admin(p_actor_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  SELECT c.employee_id INTO v_emp FROM public.accessibility_address_checks c WHERE c.report_id = p_check_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));                                                               -- 1
  PERFORM 1 FROM public.profiles p WHERE p.id = p_actor_user_id FOR SHARE;                                                     -- 2
  IF NOT public._aac_actor_is_admin(p_actor_user_id) THEN                                                                       -- read again, in a new statement
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  SELECT (e.user_id = p_actor_user_id OR p_actor_user_id = ANY (COALESCE(e.linked_user_ids, '{}'::uuid[])))
    INTO v_own FROM public.employees e WHERE e.id = v_emp FOR NO KEY UPDATE;                                                   -- 3
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  IF v_own THEN
    RETURN jsonb_build_object('ok', false, 'code', 'own_update');
  END IF;
  PERFORM 1 FROM public.accessibility_address_checks c WHERE c.employee_id = v_emp ORDER BY c.seq FOR UPDATE;                  -- 5
  SELECT * INTO v_c FROM public.accessibility_address_checks c WHERE c.report_id = p_check_id;

  IF v_c.decision_version IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_decision');
  END IF;
  IF v_c.status <> 'waiting' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_status');
  END IF;
  IF EXISTS (SELECT 1 FROM public.accessibility_address_checks n WHERE n.employee_id = v_emp AND n.seq > v_c.seq AND n.status <> 'case_open') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_newest');
  END IF;
  IF EXISTS (SELECT 1 FROM public.accessibility_address_cases k WHERE k.employee_id = v_emp AND k.status = 'open') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'case_open');
  END IF;
  -- HR decides only what its list offers: the list's own rule (accessibility_address_hr_list, needs_hr) read again under the locks. A guard who has an eligible
  -- checker again (one was assigned since the page loaded) and whose update is not overdue belongs to the supervisor.
  SELECT s.live_since INTO v_live FROM public.accessibility_address_check_settings s LIMIT 1;
  IF NOT EXISTS (SELECT 1 FROM public.employees g WHERE g.id = v_emp
                    AND (g.detachment_id IS NULL OR NOT public._aac_has_checker(v_emp) OR public._aac_overdue(v_c.submitted_at, v_live, now()))) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_needs_hr');
  END IF;
  IF p_ruling IS NULL OR p_ruling NOT IN ('confirm', 'keep_old', 'typed') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_ruling');
  END IF;
  IF p_ruling = 'keep_old' AND ((public._aac_clean(v_c.chain_before_street) IS NULL AND public._aac_clean(v_c.chain_before_barangay) IS NULL
                                 AND public._aac_clean(v_c.chain_before_city) IS NULL)
       OR public._aac_same(v_c.chain_before_street, v_c.chain_before_barangay, v_c.chain_before_city, v_c.sent_street, v_c.sent_barangay, v_c.sent_city)) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_ruling');
  END IF;
  IF p_ruling = 'typed' THEN
    v_typed := public._aac_typed_address(p_street, p_barangay, p_city);
    IF NOT (v_typed ->> 'ok')::boolean THEN
      RETURN jsonb_build_object('ok', false, 'code', v_typed ->> 'code');
    END IF;
  END IF;

  SELECT e.street, e.barangay, e.city INTO v_cs, v_cb, v_cc FROM public.employees e WHERE e.id = v_emp;
  IF public._aac_clean(v_cs) IS DISTINCT FROM public._aac_clean(p_expected_street)
     OR public._aac_clean(v_cb) IS DISTINCT FROM public._aac_clean(p_expected_barangay)
     OR public._aac_clean(v_cc) IS DISTINCT FROM public._aac_clean(p_expected_city) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale');
  END IF;

  v_actor_emp := public._aac_actor_employee(p_actor_user_id);
  v_rcpt := public._aac_guard_recipients(v_emp);

  IF p_ruling = 'confirm' THEN
    UPDATE public.accessibility_address_checks
       SET status = 'confirmed', decided_by = p_actor_user_id, decided_by_employee = v_actor_emp, decided_at = now(),
           how_checked = 'hr', decision_version = decision_version + 1
     WHERE report_id = p_check_id;
    INSERT INTO public.accessibility_address_confirmed (employee_id, street, barangay, city, source, source_check, confirmed_by, confirmed_at)
    VALUES (v_emp, v_cs, v_cb, v_cc, 'hr', p_check_id, p_actor_user_id, now())
    ON CONFLICT (employee_id) DO UPDATE
       SET street = EXCLUDED.street, barangay = EXCLUDED.barangay, city = EXCLUDED.city, source = EXCLUDED.source,
           source_check = EXCLUDED.source_check, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at;
    INSERT INTO public.accessibility_address_check_events (employee_id, check_id, event, actor, detail)
    VALUES (v_emp, p_check_id, 'hr_confirmed', p_actor_user_id, '{}'::jsonb) RETURNING id INTO v_event;
    PERFORM public._aac_audit(p_actor_user_id, 'admin', 'accessibility.address_hr_confirm', p_check_id,
                              jsonb_build_object('checkId', p_check_id, 'employeeId', v_emp, 'eventId', v_event));
    RETURN jsonb_build_object('ok', true, 'code', 'ok', 'ruling', 'confirm', 'version', v_c.decision_version + 1);
  END IF;

  -- keep_old / typed: an already-ruled case records what HR did
  IF (public._aac_clean(v_c.chain_before_street) IS NULL AND public._aac_clean(v_c.chain_before_barangay) IS NULL AND public._aac_clean(v_c.chain_before_city) IS NULL)
     OR public._aac_same(v_c.chain_before_street, v_c.chain_before_barangay, v_c.chain_before_city, v_c.sent_street, v_c.sent_barangay, v_c.sent_city) THEN
    v_outcome := 'disputed';
  ELSIF public._aac_same(v_cs, v_cb, v_cc, v_c.sent_street, v_c.sent_barangay, v_c.sent_city) THEN
    v_outcome := 'restored';
  ELSE
    v_outcome := 'changed_since';
  END IF;
  IF p_ruling = 'keep_old' THEN
    v_ws := v_c.chain_before_street; v_wb := v_c.chain_before_barangay; v_wc := v_c.chain_before_city;
  ELSE
    v_ws := v_typed ->> 'street'; v_wb := v_typed ->> 'barangay'; v_wc := v_typed ->> 'city';
  END IF;
  SELECT * INTO v_saved FROM public._aac_set_address(v_emp, v_ws, v_wb, v_wc);
  v_ts := v_saved.o_street; v_tb := v_saved.o_barangay; v_tc := v_saved.o_city;

  INSERT INTO public.accessibility_address_cases
    (employee_id, check_id, opened_by, restored_street, restored_barangay, restored_city, flagged_street, flagged_barangay, flagged_city,
     restore_outcome, restored_never_checked, status, ruling, ruled_by, ruled_at, ruled_street, ruled_barangay, ruled_city)
  VALUES (v_emp, p_check_id, p_actor_user_id, v_c.chain_before_street, v_c.chain_before_barangay, v_c.chain_before_city,
          v_c.sent_street, v_c.sent_barangay, v_c.sent_city, v_outcome, NOT v_c.chain_before_confirmed, 'ruled', p_ruling, p_actor_user_id, now(), v_ts, v_tb, v_tc)
  RETURNING id INTO v_case;
  UPDATE public.accessibility_address_checks
     SET status = 'hr_ruled', decided_by = p_actor_user_id, decided_by_employee = v_actor_emp, decided_at = now(),
         how_checked = 'hr', decision_version = decision_version + 1
   WHERE report_id = p_check_id;
  INSERT INTO public.accessibility_address_confirmed (employee_id, street, barangay, city, source, source_check, confirmed_by, confirmed_at)
  VALUES (v_emp, v_ts, v_tb, v_tc, 'hr', p_check_id, p_actor_user_id, now())
  ON CONFLICT (employee_id) DO UPDATE
     SET street = EXCLUDED.street, barangay = EXCLUDED.barangay, city = EXCLUDED.city, source = EXCLUDED.source,
         source_check = EXCLUDED.source_check, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at;
  INSERT INTO public.accessibility_address_check_events (employee_id, check_id, case_id, event, actor, detail)
  VALUES (v_emp, p_check_id, v_case, 'ruled', p_actor_user_id,
          jsonb_build_object('ruling', p_ruling, 'outcome', v_outcome, 'hr_decide', true, 'notice_recipients', cardinality(v_rcpt)))
  RETURNING id INTO v_event;
  PERFORM public._aac_audit(p_actor_user_id, 'admin', 'accessibility.address_rule', p_check_id,
                            jsonb_build_object('checkId', p_check_id, 'caseId', v_case, 'employeeId', v_emp, 'ruling', p_ruling, 'eventId', v_event));
  PERFORM public._aac_notify_guard(v_rcpt, 'accessibility_address_ruled', v_event, p_ruling, NULL, v_c.submitted_at);
  RETURN jsonb_build_object('ok', true, 'code', 'ok', 'ruling', p_ruling, 'case_id', v_case, 'version', v_c.decision_version + 1,
                            'saved', jsonb_build_object('street', v_ts, 'barangay', v_tb, 'city', v_tc));
END
$fn$;

COMMENT ON FUNCTION public.accessibility_address_rule(uuid, uuid, text, text, text, text, text, text, text) IS
  'F6: HR rules on an open flag case (any active admin). Returns jsonb {ok, code, ruling, saved}. Codes: ok, not_allowed, own_update, not_found, wrong_status, bad_ruling, bad_input, bad_city, stale. Lock order: option_list advisory (shared), the admin''s profile, the guard''s employees row, the guard''s checks, the case. SECURITY INVOKER, service role only.';
COMMENT ON FUNCTION public.accessibility_address_hr_decide(uuid, integer, uuid, text, text, text, text, text, text, text) IS
  'F6: HR decides a check no supervisor handled (confirm, keep_old or typed). Returns jsonb {ok, code, ruling, case_id, version, saved}. Codes: ok, not_allowed, own_update, not_found, stale_decision, wrong_status, not_newest, case_open, not_needs_hr, bad_ruling, bad_input, bad_city, stale. SECURITY INVOKER, service role only.';

REVOKE ALL ON FUNCTION public.accessibility_address_rule(uuid, uuid, text, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_address_hr_decide(uuid, integer, uuid, text, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_address_rule(uuid, uuid, text, text, text, text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_address_hr_decide(uuid, integer, uuid, text, text, text, text, text, text, text) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 9. List functions (Task 5): every full-address read proves CURRENT scope in the same statement it projects the address (a transfer or an assignment
--    removed between the page load and the click can never leave an address with the wrong reader). service_role only, SECURITY INVOKER, search_path ''.
--    Each returns a typed table. EVERY call yields at least one row: a refusal / not-live / bad-view answer is ONE row whose `code` is not 'ok' and whose other
--    columns are NULL; data rows carry code 'ok'. Never a flag_note in anything a supervisor or a guard can read (HR's list is the only reader of the note).
-- ---------------------------------------------------------------------------------------------------------------------

-- The display name of a person: the employee's name, else the account's. NULL when neither is known.
CREATE OR REPLACE FUNCTION public._aac_name(p_employee uuid, p_user uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT COALESCE(
    (SELECT NULLIF(btrim(COALESCE(NULLIF(btrim(e.full_name), ''), concat_ws(' ', e.first_name, e.last_name))), '') FROM public.employees e WHERE e.id = p_employee),
    (SELECT NULLIF(btrim(p.full_name), '') FROM public.profiles p WHERE p.id = p_user))
$fn$;

-- Warnings input: how many OTHER active employees have this same cleaned street + barangay + city (city through the option list). Blank street counts 0
-- (every blank-street guard would match; "no street" is its own warning). Active = not one of the five permanent-out statuses
-- (lib/employee-statuses.ts EMPLOYEE_INACTIVE_STATUSES).
CREATE OR REPLACE FUNCTION public._aac_shared_count(p_employee uuid, p_street text, p_barangay text, p_city text) RETURNS integer
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT CASE WHEN public._aac_clean(p_street) IS NULL THEN 0 ELSE
    (SELECT count(*)::integer FROM public.employees o
      WHERE o.id <> p_employee
        AND o.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
        AND lower(public._aac_clean(o.street)) = lower(public._aac_clean(p_street))
        AND lower(public._aac_clean(o.barangay)) IS NOT DISTINCT FROM lower(public._aac_clean(p_barangay))
        AND public._aac_city_key(o.city) IS NOT DISTINCT FROM public._aac_city_key(p_city))
  END
$fn$;

-- The clearance result (display only, never an automatic confirmation): the newest F5 approver check on this guard that is still OWNED (published, still the
-- submission's approval, an address document). corrected: the sent address against the approver's transcription of the scan (new_*, ALWAYS: to_* is what HR
-- saved and can differ from the scan) -> match | differs. matches (no address stored): F5's fingerprint (submission, attempt, street, barangay, city, province,
-- cleaned, case-sensitive; province = the employee's current one) recomputed from the SENT address -> match | unknown ("matched the address on file then").
CREATE OR REPLACE FUNCTION public._aac_clearance(p_employee uuid, p_street text, p_barangay text, p_city text)
RETURNS TABLE (kind text, result text, checked_at timestamptz)
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT a.approver_check,
         CASE WHEN a.approver_check = 'corrected' THEN
                CASE WHEN public._aac_same(p_street, p_barangay, p_city, a.new_street, a.new_barangay, a.new_city) THEN 'match' ELSE 'differs' END
              WHEN encode(sha256(convert_to(jsonb_build_array(a.submission_id, a.attempt_id, public._aac_clean(p_street), public._aac_clean(p_barangay),
                                                              public._aac_clean(p_city), public._aac_clean(e.province))::text, 'UTF8')), 'hex') = a.address_fingerprint THEN 'match'
              ELSE 'unknown' END,
         a.checked_at
    FROM public.doc201_renewal_address_approval a
    JOIN public.doc201_renewal_submissions s ON s.id = a.submission_id
    JOIN public.employees e ON e.id = p_employee
   WHERE s.employee_id = p_employee
     AND public.doc201_renewal_address_approval_owned(a.submission_id)
   ORDER BY a.checked_at DESC, a.submission_id
   LIMIT 1
$fn$;

-- The newest waiting check of each guard the checker can check NOW (the one definition behind the waiting list and the Home count, so the two always agree).
-- p_preview: p_checker is the previewed supervisor's EMPLOYEE id (an admin's read-only preview); else p_actor is the supervisor's login and the full scope
-- verdict applies. The assignment join only narrows the candidates cheaply; the verdict decides.
CREATE OR REPLACE FUNCTION public._aac_waiting_ids(p_actor uuid, p_checker uuid, p_preview boolean) RETURNS TABLE (report_id uuid)
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  SELECT w.report_id
    FROM (SELECT DISTINCT ON (c.employee_id) c.report_id, c.employee_id
            FROM public.accessibility_address_checks c
            JOIN public.employees g ON g.id = c.employee_id
           WHERE c.status = 'waiting' AND p_checker IS NOT NULL
             AND EXISTS (SELECT 1 FROM public.detachment_supervisors ds WHERE ds.detachment_id = g.detachment_id AND ds.employee_id = p_checker)
           ORDER BY c.employee_id, c.seq DESC) w
   WHERE CASE WHEN p_preview THEN public._aac_employee_can_check(p_checker, w.employee_id)
              ELSE public._aac_check_scope(p_actor, w.employee_id) = 'ok' END
$fn$;

-- SUPERVISOR LIST. p_view: waiting (the newest waiting check of each guard the checker can check now) | recent (checks THIS checker decided that still have an
-- OPEN case, any age, or were decided in the last 15 days; address columns only while the guard is still in scope, else NULL and in_scope false) | count
-- (ONE row: waiting_count, the Home card). The checker is the actor (an active non-admin supervisor, full _aac_check_scope per guard) or, when the actor is an
-- active admin, the EMPLOYEE p_preview_employee (_aac_employee_can_check; rows are read-only, can_act false). While live_since is NULL every view answers
-- one 'not_live' row and no address leaves. code: ok | not_allowed | not_live | bad_view.
-- Columns: report_id = the check's id (its report); case_* = the newest case of THAT check; case_open = the guard has an open case now (confirm / flag are
-- refused then); restore_* = the address a flag would put back (chain_before); restore_never_checked = no supervisor ever confirmed it; is_overdue = the
-- 7-day rule; can_act = the actor may decide this row now (never in preview, never out of scope; on `waiting` not while a case is open; on `recent` only a flagged check whose case is still open (withdraw) or a confirmed check that is still the guard's newest with no case open (flag again)).
CREATE OR REPLACE FUNCTION public.accessibility_address_supervisor_list(p_actor uuid, p_view text, p_preview_employee uuid DEFAULT NULL)
RETURNS TABLE (
  code text, live_since timestamptz, waiting_count integer,
  report_id uuid, employee_id uuid, guard_code text, guard_name text, detachment_id uuid, detachment_name text,
  seq bigint, submitted_at timestamptz, check_status text, decision_version integer, decided_at timestamptz, how_checked text, flag_reason text,
  case_id uuid, case_status text, restore_outcome text, case_open boolean, is_overdue boolean, in_scope boolean, can_act boolean,
  before_street text, before_barangay text, before_city text, sent_street text, sent_barangay text, sent_city text,
  current_street text, current_barangay text, current_city text, restore_street text, restore_barangay text, restore_city text, restore_never_checked boolean,
  shared_count integer, detachment_address_1 text, detachment_address_2 text, detachment_city text,
  clearance_kind text, clearance text, clearance_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
#variable_conflict use_column
DECLARE
  v_live    timestamptz;
  v_checker uuid;
  v_preview boolean := false;
  v_now     timestamptz := now();
BEGIN
  IF p_view IS NULL OR p_view NOT IN ('waiting', 'recent', 'count') THEN
    code := 'bad_view'; RETURN NEXT; RETURN;
  END IF;
  IF public._aac_actor_is_admin(p_actor) THEN
    IF p_preview_employee IS NULL THEN
      code := 'not_allowed'; RETURN NEXT; RETURN;
    END IF;
    v_preview := true;
    v_checker := p_preview_employee;
  ELSIF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor AND p.status = 'active' AND 'supervisor' = ANY (COALESCE(p.roles, '{}'::text[]))) THEN
    v_checker := public._aac_actor_employee(p_actor);
  ELSE
    code := 'not_allowed'; RETURN NEXT; RETURN;
  END IF;
  SELECT s.live_since INTO v_live FROM public.accessibility_address_check_settings s LIMIT 1;
  IF v_live IS NULL THEN
    code := 'not_live'; RETURN NEXT; RETURN;
  END IF;

  IF p_view = 'count' THEN
    code := 'ok'; live_since := v_live;
    SELECT count(*)::integer INTO waiting_count FROM public._aac_waiting_ids(p_actor, v_checker, v_preview);
    RETURN NEXT; RETURN;
  END IF;

  RETURN QUERY
  WITH sel AS (
    SELECT w.report_id FROM public._aac_waiting_ids(p_actor, v_checker, v_preview) w WHERE p_view = 'waiting'
    UNION
    SELECT c.report_id FROM public.accessibility_address_checks c
     WHERE p_view = 'recent' AND v_checker IS NOT NULL AND c.decided_by_employee = v_checker AND c.status IN ('confirmed', 'flagged', 'hr_ruled')
       AND (c.decided_at >= v_now - interval '15 days'
            OR EXISTS (SELECT 1 FROM public.accessibility_address_cases k WHERE k.check_id = c.report_id AND k.status = 'open'))
  )
  SELECT 'ok'::text, v_live, NULL::integer,
         c.report_id, c.employee_id, e.guard_code, public._aac_name(c.employee_id, NULL), 
         CASE WHEN sc.in_scope THEN e.detachment_id END, CASE WHEN sc.in_scope THEN d.name END,
         c.seq, c.submitted_at, c.status, c.decision_version, c.decided_at, c.how_checked, c.flag_reason,
         kc.id, kc.status, kc.restore_outcome,
         EXISTS (SELECT 1 FROM public.accessibility_address_cases o WHERE o.employee_id = c.employee_id AND o.status = 'open'),
         public._aac_overdue(c.submitted_at, v_live, v_now) AND c.status = 'waiting', sc.in_scope,
         (NOT v_preview) AND sc.in_scope
           AND CASE WHEN p_view = 'waiting' THEN NOT EXISTS (SELECT 1 FROM public.accessibility_address_cases o WHERE o.employee_id = c.employee_id AND o.status = 'open')
                    -- recent: the writers' own rules. A flag can be withdrawn while this check's case is open; a confirmation can be flagged again while it is the
                    -- guard's newest check and no case is open
                    ELSE (c.status = 'flagged' AND kc.status = 'open')
                      OR (c.status = 'confirmed'
                          AND NOT EXISTS (SELECT 1 FROM public.accessibility_address_cases o WHERE o.employee_id = c.employee_id AND o.status = 'open')
                          AND NOT EXISTS (SELECT 1 FROM public.accessibility_address_checks n WHERE n.employee_id = c.employee_id AND n.seq > c.seq AND n.status <> 'case_open'))
               END,
         CASE WHEN sc.in_scope THEN c.before_street END, CASE WHEN sc.in_scope THEN c.before_barangay END, CASE WHEN sc.in_scope THEN c.before_city END,
         CASE WHEN sc.in_scope THEN c.sent_street END, CASE WHEN sc.in_scope THEN c.sent_barangay END, CASE WHEN sc.in_scope THEN c.sent_city END,
         CASE WHEN sc.in_scope THEN e.street END, CASE WHEN sc.in_scope THEN e.barangay END, CASE WHEN sc.in_scope THEN e.city END,
         CASE WHEN sc.in_scope THEN c.chain_before_street END, CASE WHEN sc.in_scope THEN c.chain_before_barangay END, CASE WHEN sc.in_scope THEN c.chain_before_city END,
         NOT c.chain_before_confirmed,
         CASE WHEN sc.in_scope THEN public._aac_shared_count(c.employee_id, c.sent_street, c.sent_barangay, c.sent_city) END,
         CASE WHEN sc.in_scope THEN d.address_1 END, CASE WHEN sc.in_scope THEN d.address_2 END, CASE WHEN sc.in_scope THEN d.city END,
         cl.kind, cl.result, cl.checked_at
    FROM sel
    JOIN public.accessibility_address_checks c ON c.report_id = sel.report_id
    JOIN public.employees e ON e.id = c.employee_id
    LEFT JOIN public.detachments d ON d.id = e.detachment_id
    CROSS JOIN LATERAL (SELECT CASE WHEN v_preview THEN public._aac_employee_can_check(v_checker, c.employee_id)
                                    ELSE public._aac_check_scope(p_actor, c.employee_id) = 'ok' END AS in_scope) sc
    LEFT JOIN LATERAL (SELECT k.id, k.status, k.restore_outcome FROM public.accessibility_address_cases k WHERE k.check_id = c.report_id
                        ORDER BY k.opened_at DESC, k.id LIMIT 1) kc ON true
    LEFT JOIN LATERAL (SELECT * FROM public._aac_clearance(c.employee_id, c.sent_street, c.sent_barangay, c.sent_city)) cl ON sc.in_scope
   ORDER BY (CASE WHEN p_view = 'waiting' THEN c.submitted_at END) ASC NULLS LAST, c.decided_at DESC NULLS LAST, c.seq;
END
$fn$;

-- HR LIST (any active admin; otherwise ONE 'not_allowed' row). p_view: cases (every OPEN case, oldest first, with the private note) | needs_hr (the newest
-- waiting check of each guard with no open case that is overdue OR has no eligible checker; `why`: no_detachment | no_checker | overdue, in that order of
-- precedence). code: ok | not_allowed | bad_view. Columns: report_id = the check's id; sent_* = the address the guard saved (for a case: the flagged one);
-- restore_* = the address a flag put / would put back (the case's, else the chain's); restore_never_checked = it was never confirmed by anyone;
-- current_* = on file now (what a ruling's `expected` must equal); flagged_by_name = who decided the check; flag_note = the private note (cases only).
-- clearance_* as in the supervisor list. HR's side works while live_since is NULL (is_overdue is then false).
-- PAGING (the API returns at most 1,000 rows per call): p_limit / p_offset cut the ordered list BEFORE the per-row work (shared-address count, clearance), and every
-- row carries total_count = the size of the whole view. p_limit NULL = no limit. An offset past the end returns no rows (so no total): the caller asks again.
CREATE OR REPLACE FUNCTION public.accessibility_address_hr_list(p_actor uuid, p_view text, p_limit integer DEFAULT NULL, p_offset integer DEFAULT 0)
RETURNS TABLE (
  code text, live_since timestamptz, why text, total_count integer,
  report_id uuid, employee_id uuid, guard_code text, guard_name text, detachment_id uuid, detachment_name text,
  seq bigint, submitted_at timestamptz, check_status text, decision_version integer, is_overdue boolean,
  case_id uuid, opened_at timestamptz, flag_reason text, how_checked text, flag_note text, flagged_by_name text, restore_outcome text, restore_never_checked boolean,
  before_street text, before_barangay text, before_city text, sent_street text, sent_barangay text, sent_city text,
  current_street text, current_barangay text, current_city text, restore_street text, restore_barangay text, restore_city text,
  shared_count integer, detachment_address_1 text, detachment_address_2 text, detachment_city text,
  clearance_kind text, clearance text, clearance_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
#variable_conflict use_column
DECLARE
  v_live timestamptz;
  v_now  timestamptz := now();
BEGIN
  IF NOT public._aac_actor_is_admin(p_actor) THEN
    code := 'not_allowed'; RETURN NEXT; RETURN;
  END IF;
  IF p_view IS NULL OR p_view NOT IN ('cases', 'needs_hr') THEN
    code := 'bad_view'; RETURN NEXT; RETURN;
  END IF;
  SELECT s.live_since INTO v_live FROM public.accessibility_address_check_settings s LIMIT 1;

  RETURN QUERY
  WITH sel AS (
    SELECT k.check_id AS report_id, k.id AS case_id, NULL::text AS why
      FROM public.accessibility_address_cases k WHERE p_view = 'cases' AND k.status = 'open'
    UNION ALL
    SELECT w.report_id, NULL::uuid, w.why
      FROM (SELECT DISTINCT ON (c.employee_id) c.report_id, c.employee_id, c.submitted_at, c.seq
              FROM public.accessibility_address_checks c
             WHERE p_view = 'needs_hr' AND c.status = 'waiting'
               AND NOT EXISTS (SELECT 1 FROM public.accessibility_address_cases o WHERE o.employee_id = c.employee_id AND o.status = 'open')
             ORDER BY c.employee_id, c.seq DESC) n
      CROSS JOIN LATERAL (SELECT n.report_id,
                                 CASE WHEN (SELECT g.detachment_id FROM public.employees g WHERE g.id = n.employee_id) IS NULL THEN 'no_detachment'
                                      WHEN NOT public._aac_has_checker(n.employee_id) THEN 'no_checker'
                                      WHEN public._aac_overdue(n.submitted_at, v_live, v_now) THEN 'overdue' END AS why) w
     WHERE w.why IS NOT NULL
  ),
  paged AS (
    SELECT s.report_id, s.case_id, s.why, (count(*) OVER ())::integer AS total
      FROM sel s
      JOIN public.accessibility_address_checks c ON c.report_id = s.report_id
      LEFT JOIN public.accessibility_address_cases k ON k.id = s.case_id
     ORDER BY (CASE WHEN p_view = 'cases' THEN k.opened_at ELSE c.submitted_at END), c.seq
     LIMIT (CASE WHEN p_limit IS NULL THEN NULL ELSE GREATEST(p_limit, 0) END) OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT 'ok'::text, v_live, sel.why, sel.total,
         c.report_id, c.employee_id, e.guard_code, public._aac_name(c.employee_id, NULL), e.detachment_id, d.name,
         c.seq, c.submitted_at, c.status, c.decision_version, public._aac_overdue(c.submitted_at, v_live, v_now) AND c.status = 'waiting',
         k.id, k.opened_at, c.flag_reason, c.how_checked, CASE WHEN k.id IS NOT NULL THEN c.flag_note END,
         CASE WHEN k.id IS NOT NULL THEN public._aac_name(c.decided_by_employee, c.decided_by) END,
         k.restore_outcome, CASE WHEN k.id IS NOT NULL THEN k.restored_never_checked ELSE NOT c.chain_before_confirmed END,
         c.before_street, c.before_barangay, c.before_city, c.sent_street, c.sent_barangay, c.sent_city,
         e.street, e.barangay, e.city,
         CASE WHEN k.id IS NOT NULL THEN k.restored_street ELSE c.chain_before_street END,
         CASE WHEN k.id IS NOT NULL THEN k.restored_barangay ELSE c.chain_before_barangay END,
         CASE WHEN k.id IS NOT NULL THEN k.restored_city ELSE c.chain_before_city END,
         public._aac_shared_count(c.employee_id, c.sent_street, c.sent_barangay, c.sent_city), d.address_1, d.address_2, d.city,
         cl.kind, cl.result, cl.checked_at
    FROM paged sel
    JOIN public.accessibility_address_checks c ON c.report_id = sel.report_id
    JOIN public.employees e ON e.id = c.employee_id
    LEFT JOIN public.detachments d ON d.id = e.detachment_id
    LEFT JOIN public.accessibility_address_cases k ON k.id = sel.case_id
    LEFT JOIN LATERAL (SELECT * FROM public._aac_clearance(c.employee_id, c.sent_street, c.sent_barangay, c.sent_city)) cl ON true
   ORDER BY (CASE WHEN p_view = 'cases' THEN k.opened_at ELSE c.submitted_at END), c.seq;
END
$fn$;

-- LABELS for the Submissions column: one row per given report that has a check (reports without one get no row: pre-launch reports read "-"). No address, no
-- note. decided_by_name = the decider's employee name, else their account name; case_status = the newest case of the check; is_overdue = the 7-day rule.
-- No actor argument: the caller (the admin Submissions page) gates on an active admin with Deployment access before calling. NULL / empty array = no rows.
CREATE OR REPLACE FUNCTION public.accessibility_address_check_labels(p_report_ids uuid[])
RETURNS TABLE (report_id uuid, status text, submitted_at timestamptz, decided_at timestamptz, decided_by_name text, how_checked text, case_status text, is_overdue boolean)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
  SELECT c.report_id, c.status, c.submitted_at, c.decided_at, public._aac_name(c.decided_by_employee, c.decided_by), c.how_checked, kc.status,
         public._aac_overdue(c.submitted_at, (SELECT s.live_since FROM public.accessibility_address_check_settings s LIMIT 1), now()) AND c.status = 'waiting'
    FROM public.accessibility_address_checks c
    LEFT JOIN LATERAL (SELECT k.status FROM public.accessibility_address_cases k WHERE k.check_id = c.report_id ORDER BY k.opened_at DESC, k.id LIMIT 1) kc ON true
   WHERE c.report_id = ANY (COALESCE(p_report_ids, '{}'::uuid[]))
$fn$;

COMMENT ON FUNCTION public.accessibility_address_supervisor_list(uuid, text, uuid) IS
  'F6: the supervisor''s address list (waiting | recent | count), address and current scope in ONE statement; admin preview by employee id is read-only. One non-ok row for not_allowed / not_live / bad_view. Never returns the private note. SECURITY INVOKER, service role only.';
COMMENT ON FUNCTION public.accessibility_address_hr_list(uuid, text, integer, integer) IS
  'F6: HR''s lists (cases = open cases with the private note; needs_hr = overdue or no eligible checker) for any active admin, paged in SQL (p_limit / p_offset, total_count on every row); one not_allowed row otherwise. SECURITY INVOKER, service role only.';
COMMENT ON FUNCTION public.accessibility_address_check_labels(uuid[]) IS
  'F6: check status, decider name and how for the given reports (the Submissions column). No address, no note. SECURITY INVOKER, service role only; the caller gates on an active admin.';

REVOKE ALL ON FUNCTION public._aac_name(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_shared_count(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_clearance(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_waiting_ids(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_address_supervisor_list(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_address_hr_list(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_address_check_labels(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._aac_name(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_shared_count(uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_clearance(uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_waiting_ids(uuid, uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_address_supervisor_list(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_address_hr_list(uuid, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_address_check_labels(uuid[]) TO service_role;
