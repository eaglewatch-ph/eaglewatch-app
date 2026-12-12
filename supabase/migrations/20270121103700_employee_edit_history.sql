-- Employee edit history (#2746, PR 1): every change to a public.employees row is recorded by the database, with who made it.
--
-- WHAT. A new table public.employee_edit_history (one row per employees INSERT / UPDATE / DELETE statement-row that changes something)
-- and two AFTER row triggers on public.employees that append to it through one SECURITY DEFINER function. `changes` is
-- {"<column>": {"old": .., "new": ..}} for a value column, {"<column>": {"withheld": true}} for a withheld one. History starts at the
-- apply moment (no backfill). The page that reads it ships in PR 2; this PR changes no screen.
--
-- WHY A TRIGGER. Imports, guard movements, link RPCs and every other screen write employees too; only the database sees them all.
-- AFTER (not BEFORE): the row it sees is the FINAL row after links_version, name sync, canon, licence guards; a refused save writes nothing.
-- The triggers are named a0_* so they fire FIRST among the AFTER triggers (name order): a change that cascades into a nested employees UPDATE
-- (awol_auto_offramp_trg, tr_employees_episode_lifecycle) is then recorded before its consequence; the $post$ block asserts the order.
--
-- VALUE ALLOWLIST (not a denylist). c_value_cols below = the columns the Edit page (edit/page.tsx EMPLOYEE_EDIT_COLUMNS) and the Profile
-- page (EMPLOYEE_PROFILE_COLUMNS) already show to HR, plus the open roster columns (AUTHENTICATED_EMPLOYEE_COLUMNS), minus the government-ID /
-- bank-account set (sss_number, bir_tin, philhealth_prn, hdmf_id, gss_number, license_task_number, atm_number, atm_card_number,
-- atm_bank_name, with_atm). Every other column (rate, remarks, google_form_name, interview_date, recruitment scoring, training batches,
-- the address_* mailing copy, geocode stamps, placeholder keys, ...) stores {"withheld": true}: the history never shows HR a value no HR
-- screen shows today. full_name_unaccent is generated from full_name and never recorded. A column added LATER is withheld by default and the
-- pgTAP drift check (supabase/tests/employee_edit_history.test.sql) plus the $post$ block below fail until a migration classifies it.
-- public.employees_edit_history_columns() is the single source of the three sets.
--
-- BOOKKEEPING. `bookkeeping` is true when EVERY changed key is a system stamp (BOOKKEEPING list below); the reader (PR 2) hides those
-- entries behind a toggle. Nothing is dropped at capture. awol_notice_sequence is NOT bookkeeping (it drives a visible notice number).
--
-- WHO (actor_source). 'session' = the verified JWT sub (a malformed sub is NOT trusted: no actor, falls through); an impersonated session
-- also stores impersonator_id from the signed ew_impersonator claim. 'ew_actor' = the ew.actor setting a SQL wrapper sets. 'service_header'
-- = the x-ew-actor request header, trusted ONLY when the claims role AND the effective role are service_role (a session cannot forge it);
-- the x-ew-impersonator header next to it (same trust rule, only read when x-ew-actor was accepted) stores impersonator_id for an
-- impersonated edit made through a service-role path.
-- 'service_role' = service-role claims, no actor. 'system' = no claims at all (cron SQL, migrations, direct connections).
-- No EXCEPTION blocks anywhere in the trigger function: every cast is guarded by pg_input_is_valid / a uuid regex, so a malformed claim or
-- header can never abort an employees write (the 22P02 class of #2830 / #2910) and no subtransaction is opened per row.
--
-- ACCESS. RLS on, NO policy, every API role revoked; service_role gets SELECT only (the reader runs behind the page's admin gate, repo PII
-- pattern). The identity sequence and both functions are closed to every API role. The trigger function runs as its owner.
--
-- ROLLBACK (emergency, keeps history and the read path; atomic, both write paths unblocked; re-enable the same way with ENABLE TRIGGER):
--   SET lock_timeout = '5s'; BEGIN;
--   ALTER TABLE public.employees DISABLE TRIGGER a0_employees_edit_history_upd;
--   ALTER TABLE public.employees DISABLE TRIGGER a0_employees_edit_history_insdel;
--   COMMIT;
-- ROLLBACK (teardown, destructive: loses all recorded history; only after PR 2's UI is removed and the owner confirms):
--   DROP TRIGGER a0_employees_edit_history_upd ON public.employees; DROP TRIGGER a0_employees_edit_history_insdel ON public.employees;
--   DROP FUNCTION public.employees_edit_history_log(); DROP FUNCTION public.employees_edit_history_columns();
--   DROP TABLE public.employee_edit_history;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. table + indexes
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_edit_history (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id     uuid NOT NULL,
  op              text NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  changed_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id        uuid,
  impersonator_id uuid,
  actor_source    text NOT NULL CHECK (actor_source IN ('session', 'ew_actor', 'service_header', 'service_role', 'system')),
  changes         jsonb NOT NULL DEFAULT '{}'::jsonb,
  bookkeeping     boolean NOT NULL,
  txid            bigint NOT NULL DEFAULT txid_current()
);
-- No FK to employees (like supervisor_profile_audit): the trail survives a delete and the trigger takes no KEY SHARE lock on employees.

-- The ONE ordering of the header, the list and the cursor; the partial one serves the default (non-bookkeeping) reads.
CREATE INDEX IF NOT EXISTS employee_edit_history_employee_idx
  ON public.employee_edit_history (employee_id, changed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS employee_edit_history_employee_visible_idx
  ON public.employee_edit_history (employee_id, changed_at DESC, id DESC) WHERE NOT bookkeeping;

ALTER TABLE public.employee_edit_history ENABLE ROW LEVEL SECURITY;

-- table-grant-ok: employee_edit_history: sessions and anon hold nothing and there is no policy (the closed employees columns appear in the values, so a session-readable copy would bypass the column grant); service_role holds SELECT only (the PR 2 reader behind the HR admin gate) and no write verb; rows are appended only by the SECURITY DEFINER trigger function (owner).
REVOKE ALL ON public.employee_edit_history FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.employee_edit_history TO service_role;
-- default privileges grant new sequences to service_role (20260907140000): close the identity sequence explicitly.
REVOKE ALL ON SEQUENCE public.employee_edit_history_id_seq FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.employee_edit_history IS 'One row per change to an employees row (trigger-written). changes = {col: {old,new}} for the value allowlist (employees_edit_history_columns().value_cols), {col: {withheld:true}} for every other column (government IDs, bank details and any not-yet-classified column). bookkeeping = every changed key is a system stamp. Closed to every API role except service_role SELECT.';
COMMENT ON COLUMN public.employee_edit_history.actor_source IS 'session = verified JWT sub; ew_actor = ew.actor setting; service_header = x-ew-actor header under the verified service role; service_role = service role, no actor; system = no claims.';
COMMENT ON COLUMN public.employee_edit_history.impersonator_id IS 'The super admin behind an impersonated session (signed ew_impersonator claim); NULL otherwise.';
COMMENT ON COLUMN public.employee_edit_history.changed_at IS 'clock_timestamp(): the write instant, not the transaction start. The cursor/order key together with id.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the single source of the column sets (no grants: only the trigger function and the drift checks call it)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.employees_edit_history_columns()
RETURNS TABLE (value_cols text[], withheld_cols text[], generated_cols text[], bookkeeping_cols text[])
LANGUAGE sql IMMUTABLE SET search_path = ''
AS $fn$
  SELECT
    -- value allowlist: shown to HR on the Edit / Profile pages or open roster columns
    ARRAY[
      'id', 'user_id', 'employee_type', 'guard_code', 'is_non_confirming', 'first_name', 'middle_name', 'last_name', 'suffix', 'full_name',
      'gender', 'birth_date', 'height_feet', 'height_inches', 'civil_status', 'religion', 'educational_attainment', 'employment_type',
      'photo_url', 'contact_number', 'street', 'barangay', 'city', 'province', 'postal_code', 'store_id', 'detachment_id', 'position', 'shift',
      'license_expiry_date', 'license_generation', 'area', 'status', 'created_at', 'address_is_current', 'mode_of_transportation', 'travel_time',
      'address_is_confirmed', 'build', 'personality', 'writing', 'temporary_residence', 'frequency_of_seeing_wife', 'father_name',
      'father_occupation', 'mother_name', 'mother_occupation', 'start_date', 'end_date', 'net_worth', 'latest_uniform_release',
      'latest_vitamins_release', 'distance_from_home', 'pre_orientation_score', 'supervisor_appraisal_score', 'regularization_date',
      'is_placeholder', 'email', 'person_group_id', 'emails', 'linked_user_ids', 'travel_time_to_detachment', 'language', 'skills', 'health',
      'previous_guard_codes', 'awol_notice_sequence', 'latitude', 'longitude', 'geocode_precision', 'travel_grade_admin',
      'travel_grade_admin_context', 'training_enrollment_synced_at', 'links_version'
    ]::text[],
    -- withheld: government IDs + bank (owner decision, 20260908030000) and every column no HR screen shows
    ARRAY[
      'sss_number', 'bir_tin', 'philhealth_prn', 'hdmf_id', 'gss_number', 'license_task_number', 'atm_number', 'atm_card_number',
      'atm_bank_name', 'with_atm',
      'training_01b6_batch', 'training_01b6_win_batch', 'training_01b6_jgss_batch', 'training_bsoc_batch', 'training_cut_batch',
      'date_changed_order', 'probation_order_date', 'interview_date', 'supervisor_training_date', 'rate', 'remarks', 'google_form_name',
      'children_visit_frequency', 'spouse_visit_frequency', 'travel_time_home', 'recruitment_benefit_used',
      'address_street', 'address_barangay', 'address_city', 'address_postal_code', 'remarks_updated_at', 'geocoded_at',
      'travel_grade_admin_at', 'travel_grade_admin_by', 'address_fix_dismissed_at', 'address_fix_dismissed_by', 'address_fix_note',
      'placeholder_name_key', 'placeholder_open_key'
    ]::text[],
    -- generated from full_name, always moves with it: never recorded
    ARRAY['full_name_unaccent']::text[],
    -- system stamps: an entry whose changed keys are ALL in here is flagged bookkeeping
    ARRAY[
      'training_enrollment_synced_at', 'links_version', 'license_generation', 'geocoded_at', 'remarks_updated_at', 'travel_grade_admin_at',
      'placeholder_name_key', 'placeholder_open_key'
    ]::text[]
$fn$;
REVOKE ALL ON FUNCTION public.employees_edit_history_columns() FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. the trigger function
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.employees_edit_history_log()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  c_uuid        constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_value_cols  text[];
  v_bookkeeping text[];
  v_old         jsonb;
  v_new         jsonb;
  v_changes     jsonb;
  v_book        boolean;
  v_txt         text;
  v_claims      jsonb;
  v_hdrs        jsonb;
  v_sub         text;
  v_claims_role text;
  v_eff_role    text;
  v_actor       uuid;
  v_impersonator uuid;
  v_source      text;
BEGIN
  SELECT c.value_cols, c.bookkeeping_cols INTO v_value_cols, v_bookkeeping FROM public.employees_edit_history_columns() c;

  IF TG_OP = 'INSERT' THEN
    v_new := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN
    v_old := to_jsonb(OLD);
  ELSE
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
  END IF;

  -- One statement: join the old and new column maps, keep the keys that differ (insert: every non-null new value; delete: every non-null old
  -- value), store old/new for an allowlisted key and {"withheld": true} for any other. An empty diff (a no-op UPDATE) writes nothing.
  SELECT coalesce(jsonb_object_agg(d.key,
           CASE WHEN d.key = ANY (v_value_cols)
                THEN CASE TG_OP WHEN 'INSERT' THEN jsonb_build_object('new', d.nv)
                                WHEN 'DELETE' THEN jsonb_build_object('old', d.ov)
                                ELSE jsonb_build_object('old', d.ov, 'new', d.nv) END
                ELSE jsonb_build_object('withheld', true) END), '{}'::jsonb),
         coalesce(bool_and(d.key = ANY (v_bookkeeping)), false)
    INTO v_changes, v_book
    FROM (
      SELECT coalesce(n.key, o.key) AS key, o.value AS ov, n.value AS nv
        FROM jsonb_each(coalesce(v_new, '{}'::jsonb)) n
        FULL JOIN jsonb_each(coalesce(v_old, '{}'::jsonb)) o ON o.key = n.key
       WHERE coalesce(n.key, o.key) <> 'full_name_unaccent'
         AND CASE TG_OP WHEN 'INSERT' THEN n.value <> 'null'::jsonb
                        WHEN 'DELETE' THEN o.value <> 'null'::jsonb
                        ELSE n.value IS DISTINCT FROM o.value END
    ) d;

  IF v_changes = '{}'::jsonb THEN
    RETURN NULL;
  END IF;

  -- claims (valid JSON object only; anything else is "no claims")
  v_txt := nullif(current_setting('request.jwt.claims', true), '');
  IF v_txt IS NOT NULL AND pg_input_is_valid(v_txt, 'jsonb') THEN
    v_claims := v_txt::jsonb;
    IF jsonb_typeof(v_claims) <> 'object' THEN v_claims := NULL; END IF;
  END IF;
  v_claims_role := v_claims ->> 'role';

  -- 1) a verified session: the JWT sub (legacy single claim first, as auth.uid() does). A sub that is not a uuid is not trusted.
  v_sub := coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), v_claims ->> 'sub');
  IF v_sub IS NOT NULL AND v_sub ~ c_uuid THEN
    v_actor := v_sub::uuid;
    v_source := 'session';
    v_txt := v_claims ->> 'ew_impersonator';
    IF v_txt IS NOT NULL AND v_txt ~ c_uuid THEN v_impersonator := v_txt::uuid; END IF;
  END IF;

  -- 2) the ew.actor a SQL wrapper set
  IF v_source IS NULL THEN
    v_txt := nullif(current_setting('ew.actor', true), '');
    IF v_txt IS NOT NULL AND v_txt ~ c_uuid THEN
      v_actor := v_txt::uuid;
      v_source := 'ew_actor';
    END IF;
  END IF;

  -- 3) the x-ew-actor header, ONLY under the verified service role (claims role AND effective role)
  IF v_source IS NULL AND v_claims_role = 'service_role' THEN
    v_eff_role := coalesce(nullif(current_setting('role', true), 'none'), session_user);
    IF v_eff_role = 'service_role' THEN
      v_txt := nullif(current_setting('request.headers', true), '');
      -- jsonb, not json: json input accepts an escaped NUL that ->> then cannot represent (22P05); jsonb input refuses it up front.
      IF v_txt IS NOT NULL AND pg_input_is_valid(v_txt, 'jsonb') THEN
        v_hdrs := v_txt::jsonb;
        v_txt := v_hdrs ->> 'x-ew-actor';
        IF v_txt IS NOT NULL AND v_txt ~ c_uuid THEN
          v_actor := v_txt::uuid;
          v_source := 'service_header';
          -- the super admin behind an impersonated session, forwarded by createAdminClientAs() from the verified ew_impersonator claim
          v_txt := v_hdrs ->> 'x-ew-impersonator';
          IF v_txt IS NOT NULL AND v_txt ~ c_uuid THEN v_impersonator := v_txt::uuid; END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  -- 4) service role without an actor / 5) no claims
  IF v_source IS NULL THEN
    v_source := CASE WHEN v_claims_role = 'service_role' THEN 'service_role' ELSE 'system' END;
  END IF;

  INSERT INTO public.employee_edit_history (employee_id, op, actor_id, impersonator_id, actor_source, changes, bookkeeping)
  VALUES (CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END, lower(TG_OP), v_actor, v_impersonator, v_source, v_changes, v_book);
  RETURN NULL;
END;
$fn$;
REVOKE ALL ON FUNCTION public.employees_edit_history_log() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.employees_edit_history_log() IS 'AFTER row trigger on employees (#2746): appends one employee_edit_history row per changed statement-row. No EXCEPTION blocks, no WHEN clause (a no-op UPDATE yields an empty diff and writes nothing). Value allowlist: employees_edit_history_columns().';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. triggers (no WHEN clause: a future json/point/xml column would make a row comparison abort every UPDATE)
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $t$
BEGIN
  DROP TRIGGER IF EXISTS a0_employees_edit_history_upd ON public.employees;
  DROP TRIGGER IF EXISTS a0_employees_edit_history_insdel ON public.employees;
END
$t$;
CREATE TRIGGER a0_employees_edit_history_upd
  AFTER UPDATE ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.employees_edit_history_log();
CREATE TRIGGER a0_employees_edit_history_insdel
  AFTER INSERT OR DELETE ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.employees_edit_history_log();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. $post$ assertions: fail loud on drift
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post$
DECLARE
  v_val text[]; v_wh text[]; v_gen text[]; v_bk text[];
  v_live text[];
  v_priv text;
BEGIN
  SELECT c.value_cols, c.withheld_cols, c.generated_cols, c.bookkeeping_cols INTO v_val, v_wh, v_gen, v_bk FROM public.employees_edit_history_columns() c;

  -- the three sets are pairwise disjoint and their union is exactly the live column set
  IF EXISTS (SELECT 1 FROM unnest(v_val) x WHERE x = ANY (v_wh) OR x = ANY (v_gen))
     OR EXISTS (SELECT 1 FROM unnest(v_wh) x WHERE x = ANY (v_gen)) THEN
    RAISE EXCEPTION 'employee_edit_history: value / withheld / generated column sets overlap';
  END IF;
  SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_live
    FROM pg_attribute a WHERE a.attrelid = 'public.employees'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  IF v_live IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(v_val || v_wh || v_gen) x) THEN
    RAISE EXCEPTION 'employee_edit_history: employees columns drifted from the classified sets; unclassified=%, stale=%',
      (SELECT array_agg(x) FROM unnest(v_live) x WHERE NOT x = ANY (v_val || v_wh || v_gen)),
      (SELECT array_agg(x) FROM unnest(v_val || v_wh || v_gen) x WHERE NOT x = ANY (v_live));
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_bk) x WHERE NOT x = ANY (v_val || v_wh)) THEN
    RAISE EXCEPTION 'employee_edit_history: a bookkeeping column is not a classified employees column';
  END IF;

  -- no privilege for anon / authenticated on the table; service_role SELECT only
  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('anon', 'public.employee_edit_history', v_priv) OR has_table_privilege('authenticated', 'public.employee_edit_history', v_priv) THEN
      RAISE EXCEPTION 'employee_edit_history: anon/authenticated holds % on the table', v_priv;
    END IF;
    IF v_priv <> 'SELECT' AND has_table_privilege('service_role', 'public.employee_edit_history', v_priv) THEN
      RAISE EXCEPTION 'employee_edit_history: service_role holds % on the table', v_priv;
    END IF;
  END LOOP;
  IF NOT has_table_privilege('service_role', 'public.employee_edit_history', 'SELECT') THEN
    RAISE EXCEPTION 'employee_edit_history: service_role lost SELECT';
  END IF;
  IF has_any_column_privilege('anon', 'public.employee_edit_history', 'SELECT') OR has_any_column_privilege('authenticated', 'public.employee_edit_history', 'SELECT') THEN
    RAISE EXCEPTION 'employee_edit_history: a column-level grant is open to anon/authenticated';
  END IF;

  -- pg_input_is_valid (PostgreSQL 16+) is called by the trigger function, which plpgsql resolves at run time: fail the apply here, not every employees write
  PERFORM pg_input_is_valid('{}', 'jsonb');

  -- the identity sequence
  IF has_sequence_privilege('anon', 'public.employee_edit_history_id_seq', 'USAGE, SELECT, UPDATE')
     OR has_sequence_privilege('authenticated', 'public.employee_edit_history_id_seq', 'USAGE, SELECT, UPDATE')
     OR has_sequence_privilege('service_role', 'public.employee_edit_history_id_seq', 'USAGE, SELECT, UPDATE') THEN
    RAISE EXCEPTION 'employee_edit_history: an API role holds a privilege on the identity sequence';
  END IF;

  -- both functions: closed to every API role; the trigger function pins search_path
  IF has_function_privilege('anon', 'public.employees_edit_history_log()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.employees_edit_history_log()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.employees_edit_history_log()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.employees_edit_history_columns()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.employees_edit_history_columns()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.employees_edit_history_columns()', 'EXECUTE') THEN
    RAISE EXCEPTION 'employee_edit_history: an API role can EXECUTE one of the history functions';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.employees_edit_history_log()'::regprocedure AND p.prosecdef
                   AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c = 'search_path=""')) THEN
    RAISE EXCEPTION 'employee_edit_history: the trigger function is not SECURITY DEFINER with search_path pinned';
  END IF;

  -- RLS on, no policy; both triggers exist and are enabled
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.employee_edit_history'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.employee_edit_history'::regclass) THEN
    RAISE EXCEPTION 'employee_edit_history: RLS must be on with no policy';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.employees'::regclass AND t.tgname IN ('a0_employees_edit_history_upd', 'a0_employees_edit_history_insdel') AND t.tgenabled = 'O') <> 2 THEN
    RAISE EXCEPTION 'employee_edit_history: both triggers must exist and be enabled';
  END IF;
  -- ORDER: Postgres fires same-event triggers by name (C order). Both history triggers must sort BEFORE every other AFTER trigger on employees,
  -- so a cascading write (awol_auto_offramp_trg, tr_employees_episode_lifecycle: a nested employees UPDATE) is recorded AFTER its cause, never before it.
  IF EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.employees'::regclass AND NOT t.tgisinternal
               AND (t.tgtype & 2) = 0 AND (t.tgtype & 64) = 0
               AND t.tgname NOT IN ('a0_employees_edit_history_upd', 'a0_employees_edit_history_insdel')
               AND NOT (t.tgname COLLATE "C" > 'a0_employees_edit_history_upd' COLLATE "C" AND t.tgname COLLATE "C" > 'a0_employees_edit_history_insdel' COLLATE "C")) THEN
    RAISE EXCEPTION 'employee_edit_history: an AFTER trigger on employees sorts before the history triggers (cascaded changes would be recorded before their cause)';
  END IF;
END
$post$;
