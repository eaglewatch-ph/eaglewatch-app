-- 20270109100200_gm_file_movement_assign_ao_control_no.sql
--
-- AO control numbers are handed out by the database and never repeat (#1751).
--
-- WHY. createAOLikeMovement numbered an AO in the app (count of that day's AO-like rows + 1) BEFORE the filing call: two admins filing at once got the
-- same number (the unique index turns the second into a vague "could not save"), and deleting AO rows (bulk undo, delete report) shrinks the count so the
-- next number can equal an existing one. A "highest surviving number + 1" rule would re-issue a DELETED report's number, so the highest number ever
-- issued for a day is kept in its own row (public.ao_control_no_days) and only ever rises.
--
-- WHAT THIS FILE DOES (in this order):
--   1. public.ao_control_no_days (day PK, last_seq, updated_at): RLS on, no policy, every privilege revoked from PUBLIC, anon, authenticated and
--      service_role. Only the definer functions below touch it.
--   2. public._ao_control_no_parse(text): pure helper, YY-MM-DD-<1..9 digits> -> (day, seq); anything else, or an impossible date such as 26-02-30-1,
--      gives NULLs and never raises (a raising AFTER trigger would block the report write, a raising seed would abort this migration).
--   3. trigger ao_control_no_days_observe (AFTER INSERT OR UPDATE OF ao_control_no ON guard_movement_reports, WHEN the number is not null): every number
--      that is STORED by any path (the old app during the cutover or after a rollback, the registry form, a manual value) raises its day's high-water
--      mark, so a later delete can never bring it back. The trigger and table stay on any rollback of the function.
--   4. public._seed_ao_control_no_days(): per day, the highest well-formed suffix seen in guard_movement_reports.ao_control_no AND in
--      guard_movement_audit (new_row / old_row ao_control_no, so deleted reports count); called once below. Coverage: the audit trigger exists since
--      2026-05-13 (its backfill synthesized then-live rows only), so a numbered report deleted before that cannot be seen.
--   5. public._assign_ao_control_no(date): SECURITY DEFINER allocator, refuses 42501 unless the caller passes gm_file_movement's own gate
--      (is_active_user() AND is_admin_tier()); upserts the day's counter row (the conflicting row lock serialises same-day callers) to
--      greatest(AO-like rows of that effective date + 1, highest stored suffix + 1, counter + 1) and returns 'YY-MM-DD-SEQ'.
--   5b. (round 1 review) the allocator refuses a day outside 2000-01-01..2099-12-31 with 22023 (R1-B10: the printed prefix has two digits and the parser
--      reads them as 20YY, so a 1926 and a 2026 day would share one printed number but not one counter). It also records every number it issues in the
--      transaction-local setting app.ao_issued, which trigger 7b reads.
--   6. gm_file_movement restated from its NEWEST body (20270104110000): new top-level key assign_ao_control_no (boolean; AO-like types only; the row
--      must not carry ao_control_no), step 5d takes the number after every refusal, the number is added to the stored row after the projection, the
--      reply gains ao_control_no (null when not assigned). Signature, SECURITY INVOKER, SET search_path / lock_timeout and the grants are carried.
--
--   7. three BEFORE INSERT triggers (7a, 7b on guard_movement_reports; 7c on audit_log; reviews of rounds 1 and 2); 7a and 7b fire in this order (trigger names fire alphabetically):
--      7a. ao_control_no_days_gate_insert (R1-B8; SECURITY INVOKER, branching on current_user like guard_movement_reports_guard_returned_by,
--          20261118120400): a SESSION role (authenticated / anon) that is not an active admin-tier user may not INSERT a report carrying ao_control_no
--          (42501, fixed text). The 'gmv: insert own' policy lets any active user file their own pending report, and the definer observer would otherwise
--          let that one raw insert raise any day's owner-only counter for ever. service_role, definer functions and repairs pass.
--      7b. ao_control_no_days_unreused_insert (R1-B9; SECURITY DEFINER, JWT-free): a caller-supplied number (the old app during the deploy overlap, a
--          rollback, a manual value) whose suffix is at or below its day's high-water mark was issued before, and its report may have been deleted
--          since: the row stores a freshly allocated number instead (public._assign_ao_control_no for that day, which needs an admin-tier caller like
--          every filing), so the row never carries a number issued twice. A supplied suffix above the mark is kept and observed as before; a number
--          this transaction's own allocator just issued (app.ao_issued) is kept; text that does not parse is kept as before; a caller who is not
--          an active admin-tier user (service_role, a repair) keeps what it wrote. (R2-B3) The app.ao_issued allowance is CONSUMED by the insert that
--          uses it: the same number inserted a second time in the same transaction (after the first report was deleted) is a supplied number again.
--      7c. audit_log_movement_create_control_no (R2-B4; BEFORE INSERT on audit_log, WHEN the row is a guard_movement.create event carrying
--          metadata.control_no; SECURITY DEFINER, EXECUTE for nobody): the pre-PR app logs the number IT computed after 7b may have stored a fresh one;
--          the trigger rewrites that one metadata key to the movement's stored ao_control_no (resource_id = the movement id). No other audit_log row
--          is touched.
--
-- PRE-CHECK on production before applying (owner go; applied BEFORE the merge, the new app's key fails 22023 on the old function; dry run first inside
-- begin; ... rollback;; never supabase db push): the live gm_file_movement must be the 20270104110000 body:
--   select md5(prosrc) from pg_proc where oid = 'public.gm_file_movement(jsonb)'::regprocedure;
--   -- must equal 3b1b105de3117de294004e091822faad (live 2026-11-27). A mismatch = STOP.
-- Verify the effect afterwards: prosrc md5 of gm_file_movement equals this file's body; proconfig {search_path=public, pg_temp, lock_timeout=5s}; proacl of
-- gm_file_movement = postgres + authenticated; proacl of _assign_ao_control_no = postgres + authenticated; the trigger function, the seed function and
-- the parse helper have no EXECUTE for anyone but the owner; relacl of ao_control_no_days is empty; each day's last_seq equals the seed query's own
-- result re-run read-only after the apply (days that exist only in the audit are expected: do not compare with the count of surviving numbers).
--
-- VERSION OVERLAP: until the new app is deployed the old app keeps sending its own precomputed number (no counter); a clash is the existing 23505
-- "could not save", no wrong data. Its numbers feed the counter through the observe trigger.
-- ROLLBACK (owner's go only): restore the OLD app first (revert the merge), then re-create the 20270104110000 gm_file_movement statement:
-- sed -n '8,256p' supabase/migrations/20270104110000_gm_file_movement_backfill_no_report.sql. The counter table AND its observe trigger stay.
-- The insert triggers of 7 may be dropped (DROP TRIGGER IF EXISTS ao_control_no_days_gate_insert / ao_control_no_days_unreused_insert ON
-- public.guard_movement_reports; DROP TRIGGER IF EXISTS audit_log_movement_create_control_no ON public.audit_log; then their functions); the old app's numbers then reach the table unchanged, as before this migration.

-- table-grant-ok: ao_control_no_days: no role holds any privilege and there is no policy; the highest AO number ever issued per day is written only by the definer functions of this file (allocator, observe trigger, seed) and read by nothing else.
CREATE TABLE IF NOT EXISTS public.ao_control_no_days (
  day        date PRIMARY KEY,
  last_seq   integer NOT NULL CHECK (last_seq >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ao_control_no_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ao_control_no_days FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.ao_control_no_days IS 'Owner-only: the highest AO control number ever issued per effective date (#1751). Only ever rises, so a deleted report''s number is never issued again. Written by _assign_ao_control_no, the observe trigger and the seed; no policies, no grants.';

CREATE OR REPLACE FUNCTION public._ao_control_no_parse(p_no text, OUT o_day date, OUT o_seq integer)
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF p_no IS NULL OR p_no !~ '^[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{1,9}$' THEN
    RETURN;
  END IF;
  o_day := make_date(2000 + substr(p_no, 1, 2)::int, substr(p_no, 4, 2)::int, substr(p_no, 7, 2)::int);
  o_seq := substr(p_no, 10)::int;
EXCEPTION WHEN OTHERS THEN
  o_day := NULL;
  o_seq := NULL;
END
$function$;
REVOKE ALL ON FUNCTION public._ao_control_no_parse(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ao_control_no_days_observe()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_day date;
  v_seq integer;
BEGIN
  SELECT x.o_day, x.o_seq INTO v_day, v_seq FROM public._ao_control_no_parse(NEW.ao_control_no) x;
  IF v_day IS NOT NULL THEN
    INSERT INTO public.ao_control_no_days AS d (day, last_seq) VALUES (v_day, v_seq)
    ON CONFLICT (day) DO UPDATE SET last_seq = greatest(d.last_seq, EXCLUDED.last_seq), updated_at = now()
      WHERE d.last_seq < EXCLUDED.last_seq;
  END IF;
  RETURN NULL;
END
$function$;
REVOKE ALL ON FUNCTION public.ao_control_no_days_observe() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS ao_control_no_days_observe ON public.guard_movement_reports;
CREATE TRIGGER ao_control_no_days_observe
  AFTER INSERT OR UPDATE OF ao_control_no ON public.guard_movement_reports
  FOR EACH ROW WHEN (NEW.ao_control_no IS NOT NULL)
  EXECUTE FUNCTION public.ao_control_no_days_observe();

CREATE OR REPLACE FUNCTION public._seed_ao_control_no_days()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_rows integer;
BEGIN
  WITH nums AS (
    SELECT r.ao_control_no AS n FROM public.guard_movement_reports r WHERE r.ao_control_no IS NOT NULL
    UNION ALL
    SELECT a.new_row->>'ao_control_no' FROM public.guard_movement_audit a WHERE a.new_row->>'ao_control_no' IS NOT NULL
    UNION ALL
    SELECT a.old_row->>'ao_control_no' FROM public.guard_movement_audit a WHERE a.old_row->>'ao_control_no' IS NOT NULL
  ), parsed AS (
    SELECT x.o_day, x.o_seq FROM nums, LATERAL public._ao_control_no_parse(nums.n) x WHERE x.o_day IS NOT NULL
  )
  INSERT INTO public.ao_control_no_days AS d (day, last_seq)
  SELECT p.o_day, max(p.o_seq) FROM parsed p GROUP BY p.o_day
  ON CONFLICT (day) DO UPDATE SET last_seq = greatest(d.last_seq, EXCLUDED.last_seq), updated_at = now();
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END
$function$;
REVOKE ALL ON FUNCTION public._seed_ao_control_no_days() FROM PUBLIC, anon, authenticated, service_role;

SELECT public._seed_ao_control_no_days();

CREATE OR REPLACE FUNCTION public._assign_ao_control_no(p_day date)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_prefix text;
  v_seq    integer;
BEGIN
  -- the same gate gm_file_movement applies to an AO filing: a direct call by a non-filer must not burn numbers
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION '_assign_ao_control_no: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_day IS NULL THEN
    RAISE EXCEPTION '_assign_ao_control_no: a day is required' USING ERRCODE = '22023';
  END IF;
  -- R1-B10: the printed prefix keeps two year digits and the parser reads them as 20YY: only 2000..2099 can be numbered without two days sharing a prefix
  IF p_day < DATE '2000-01-01' OR p_day > DATE '2099-12-31' THEN
    RAISE EXCEPTION '_assign_ao_control_no: the day must be between 2000-01-01 and 2099-12-31' USING ERRCODE = '22023';
  END IF;
  v_prefix := to_char(p_day, 'YY-MM-DD') || '-';
  -- Read as the definer (no RLS gaps). The conflicting counter row's lock serialises same-day callers; the value computed before the wait may be
  -- stale, hence greatest(counter + 1, ...) on the conflict path.
  INSERT INTO public.ao_control_no_days AS d (day, last_seq)
  VALUES (p_day, greatest(
    (SELECT count(*) FROM public.guard_movement_reports r
      WHERE r.effective_date = p_day AND r.movement_type IN ('assignment_order', 'for_interview', 'for_ojt')) + 1,
    (SELECT COALESCE(max(x.o_seq), 0) + 1 FROM public.guard_movement_reports r, LATERAL public._ao_control_no_parse(r.ao_control_no) x
      WHERE r.ao_control_no LIKE v_prefix || '%' AND x.o_day = p_day)))
  ON CONFLICT (day) DO UPDATE SET last_seq = greatest(d.last_seq + 1, EXCLUDED.last_seq), updated_at = now()
  RETURNING d.last_seq INTO v_seq;
  -- remember what THIS transaction issued, so the insert trigger 7b does not mistake the number its own filing carries for a re-used one
  PERFORM set_config('app.ao_issued', COALESCE(NULLIF(current_setting('app.ao_issued', true), ''), ',') || v_prefix || v_seq::text || ',', true);
  RETURN v_prefix || v_seq::text;
END
$function$;
REVOKE ALL ON FUNCTION public._assign_ao_control_no(date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._assign_ao_control_no(date) TO authenticated;
COMMENT ON FUNCTION public._assign_ao_control_no(date) IS $cmt$Next AO control number for an effective date (#1751): upserts the day's row in ao_control_no_days (the row lock serialises same-day callers) to greatest(AO-like rows of the day + 1, highest stored suffix + 1, counter + 1) and returns YY-MM-DD-SEQ. 42501 unless is_active_user() AND is_admin_tier() (gm_file_movement's own gate). SECURITY DEFINER, lock_timeout 5s, EXECUTE for authenticated only.$cmt$;

-- ---- 7a. R1-B8: a session role may not supply an AO control number unless it is an active admin-tier user -----------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_reports_guard_ao_control_no()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- service_role, migrations / repairs and every SECURITY DEFINER function (current_user = its owner) pass; gm_file_movement is INVOKER, so an admin's filing
  -- reaches here as 'authenticated' with its own auth.uid().
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'ao_control_no may only be supplied by an administrator';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_guard_ao_control_no() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_movement_reports_guard_ao_control_no() TO service_role;
COMMENT ON FUNCTION public.guard_movement_reports_guard_ao_control_no() IS 'BEFORE INSERT guard (R1-B8): a session role (authenticated / anon) may supply ao_control_no only as an active admin-tier user, else 42501. Stops a report filer from raising the owner-only AO counter with one raw insert. SECURITY INVOKER; service_role, definer functions and repairs pass.';
DROP TRIGGER IF EXISTS ao_control_no_days_gate_insert ON public.guard_movement_reports;
CREATE TRIGGER ao_control_no_days_gate_insert
  BEFORE INSERT ON public.guard_movement_reports
  FOR EACH ROW WHEN (NEW.ao_control_no IS NOT NULL)
  EXECUTE FUNCTION public.guard_movement_reports_guard_ao_control_no();

-- ---- 7b. R1-B9: a supplied number at or below the day's high-water mark was issued before: store a fresh one ---------------------------------------
CREATE OR REPLACE FUNCTION public.ao_control_no_days_unreused()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_day date;
  v_seq integer;
  v_hw  integer;
  v_issued text := COALESCE(current_setting('app.ao_issued', true), '');
  v_tok    text := ',' || NEW.ao_control_no || ',';
BEGIN
  -- a number this very transaction's allocator issued (gm_file_movement's assign path) is the one the row must carry. R2-B3: the allowance is
  -- CONSUMED by this insert (one insertion per issued number); a later insert of the same number in the same transaction (after the first row was
  -- deleted) is a supplied number again and is re-numbered below.
  IF position(v_tok IN v_issued) > 0 THEN
    PERFORM set_config('app.ao_issued', replace(v_issued, v_tok, ','), true);
    RETURN NEW;
  END IF;
  SELECT x.o_day, x.o_seq INTO v_day, v_seq FROM public._ao_control_no_parse(NEW.ao_control_no) x;
  IF v_day IS NULL THEN
    RETURN NEW;   -- not a well-formed AO number: stored as given, as before
  END IF;
  SELECT d.last_seq INTO v_hw FROM public.ao_control_no_days d WHERE d.day = v_day;
  -- only a caller who passes the allocator's own gate is re-numbered (an admin filing); service_role / repairs keep what they wrote, and a non-admin
  -- session role never gets here (7a refused it)
  IF FOUND AND v_seq <= v_hw AND auth.uid() IS NOT NULL AND COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    NEW.ao_control_no := public._assign_ao_control_no(v_day);
    -- R3-B2: the allocator just recorded the replacement as issued; this row IS that issuance, so the allowance is consumed here too (one insertion per
    -- issued number): a later insert of the same number in this transaction (after this row was deleted) is a supplied number again.
    PERFORM set_config('app.ao_issued', replace(COALESCE(current_setting('app.ao_issued', true), ''), ',' || NEW.ao_control_no || ',', ','), true);
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.ao_control_no_days_unreused() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.ao_control_no_days_unreused() IS 'BEFORE INSERT (R1-B9): a caller-supplied AO control number whose suffix is at or below its day''s high-water mark was issued before (its report may have been deleted), so the row stores a freshly allocated number instead; a higher suffix is kept (the observe trigger then raises the mark). SECURITY DEFINER, EXECUTE for nobody.';
DROP TRIGGER IF EXISTS ao_control_no_days_unreused_insert ON public.guard_movement_reports;
CREATE TRIGGER ao_control_no_days_unreused_insert
  BEFORE INSERT ON public.guard_movement_reports
  FOR EACH ROW WHEN (NEW.ao_control_no IS NOT NULL)
  EXECUTE FUNCTION public.ao_control_no_days_unreused();

-- ---- 7c. R2-B4: the audit event of a re-numbered legacy filing names the number that was STORED ------------------------------------------------------
-- During the deploy overlap the pre-PR app computes its own ao_control_no, inserts the report (7b may store a fresh number instead) and then logs
-- 'guard_movement.create' to audit_log with metadata.control_no = ITS number (lib: createAOLikeMovement, resource_id = the movement id). This BEFORE INSERT
-- trigger corrects that one key to the movement's stored ao_control_no when they differ; every other row of audit_log is untouched (the WHEN clause).
CREATE OR REPLACE FUNCTION public.audit_log_movement_create_control_no()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_stored text;
BEGIN
  SELECT r.ao_control_no INTO v_stored FROM public.guard_movement_reports r WHERE r.id = CASE WHEN NEW.resource_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN NEW.resource_id::uuid END;   -- R3-F2: compare on the uuid side (index); a non-uuid resource_id matches nothing and never raises
  IF FOUND AND v_stored IS NOT NULL AND (NEW.metadata->>'control_no') IS DISTINCT FROM v_stored THEN
    NEW.metadata := jsonb_set(NEW.metadata, '{control_no}', to_jsonb(v_stored));
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.audit_log_movement_create_control_no() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.audit_log_movement_create_control_no() IS 'BEFORE INSERT on audit_log for guard_movement.create events that carry metadata.control_no (R2-B4): the event names the movement''s stored ao_control_no, not the number an older application computed before the database replaced a re-used one. SECURITY DEFINER, EXECUTE for nobody.';
DROP TRIGGER IF EXISTS audit_log_movement_create_control_no ON public.audit_log;
CREATE TRIGGER audit_log_movement_create_control_no
  BEFORE INSERT ON public.audit_log
  FOR EACH ROW WHEN (NEW.action = 'guard_movement.create' AND NEW.resource_type = 'guard_movement_report' AND NEW.metadata ? 'control_no')
  EXECUTE FUNCTION public.audit_log_movement_create_control_no();

CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  v_top_allowed  constant text[] := ARRAY['row', 'expected_status', 'dup_notes', 'licence_override_reason', 'require_no_tracker_report', 'assign_ao_control_no'];
  -- Columns this function owns; a row carrying any of them is refused.
  v_owned        constant text[] := ARRAY[
    'id', 'created_at', 'submitted_by', 'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status',
    'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at', 'cancelled_by', 'cancel_reason',
    'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id',
    'licence_override_reason', 'licence_override_by', 'licence_override_at'
  ];
  v_actor     uuid;
  v_row       jsonb;
  v_key       text;
  v_guard     uuid;
  v_row_det   uuid;
  v_type      text;
  v_eff       date;
  v_target    text;
  v_new_det   uuid;
  v_review    text;
  v_status    text;
  v_cur_det   uuid;
  v_dup       uuid;
  v_dup_notes text;
  v_all       jsonb;
  v_cols      text;
  v_id        uuid;
  v_rows      integer;
  v_conf      jsonb;
  v_lstate    text;
  v_ldate     date;
  v_lkind     text;
  v_lreason   text;
  v_lover     boolean := false;
  v_assign    boolean := false;
  v_ao_no     text;
BEGIN
  -- ---- 1. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_file_movement: not authorized' USING ERRCODE = '42501';
  END IF;

  -- ---- 2. validation (22023, before any write) --------------------------------------------------------------------------
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_file_movement: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p) AS k WHERE k <> ALL (v_top_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: top-level key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;

  v_row := p->'row';
  IF jsonb_typeof(v_row) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_file_movement: row must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF NOT (p ? 'expected_status') OR jsonb_typeof(p->'expected_status') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement: expected_status is required (text or null)' USING ERRCODE = '22023';
  END IF;
  IF p ? 'dup_notes' AND jsonb_typeof(p->'dup_notes') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement: dup_notes must be text' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_row->'guard_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'movement_type') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'detachment_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'effective_date') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_file_movement: row needs guard_id, movement_type, detachment_id and effective_date' USING ERRCODE = '22023';
  END IF;

  SELECT k INTO v_key FROM jsonb_object_keys(v_row) AS k WHERE k = ANY (v_owned) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: column "%" is set by the function and may not be supplied', v_key USING ERRCODE = '22023';
  END IF;
  -- Every key must be a real, live column, so the %I quoting in the INSERT below only ever sees catalog names.
  SELECT k INTO v_key
    FROM jsonb_object_keys(v_row) AS k
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                      WHERE a.attrelid = 'public.guard_movement_reports'::regclass
                        AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped)
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: "%" is not a column of guard_movement_reports', v_key USING ERRCODE = '22023';
  END IF;
  -- Only the roster import may carry its provenance note (roster_import_movement_record keys on this prefix).
  IF (v_row->>'notes') LIKE 'Auto-filed by roster reseed%' THEN
    RAISE EXCEPTION 'gm_file_movement: the roster-import note prefix is reserved' USING ERRCODE = '22023';
  END IF;

  v_guard   := (v_row->>'guard_id')::uuid;        -- a malformed value raises 22P02 before any write
  v_row_det := (v_row->>'detachment_id')::uuid;
  v_type    := v_row->>'movement_type';
  v_eff     := (v_row->>'effective_date')::date;

  -- Derived apply (D13, D14): inline mirror of public._movement_target_status(); that function is service_role-only.
  v_target := CASE v_type
                WHEN 'request_back_to_duty' THEN NULL
                WHEN 'assignment_order'     THEN 'on_duty'
                WHEN 'on_duty_borrowed'     THEN 'borrowed'
                ELSE v_type
              END;
  IF v_target IS NULL THEN
    RAISE EXCEPTION 'gm_file_movement: movement type "%" applies no status', v_type USING ERRCODE = '22023';
  END IF;
  v_new_det := CASE v_type
                 WHEN 'assignment_order' THEN v_row_det
                 WHEN 'on_duty_borrowed' THEN (v_row->>'borrowed_to_detachment_id')::uuid
               END;
  v_review  := CASE v_type
                 WHEN 'assignment_order' THEN 'deployed'
                 WHEN 'on_duty_borrowed' THEN 'borrowed'
                 ELSE 'acknowledged'
               END;
  -- Opt-in (#1751): the database hands out the AO control number; the row must not carry one (the day's counter is the only source).
  IF p ? 'assign_ao_control_no' THEN
    IF jsonb_typeof(p->'assign_ao_control_no') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'gm_file_movement: assign_ao_control_no must be a boolean' USING ERRCODE = '22023';
    END IF;
    v_assign := (p->>'assign_ao_control_no')::boolean;
  END IF;
  IF v_assign AND v_type NOT IN ('assignment_order', 'for_interview', 'for_ojt') THEN
    RAISE EXCEPTION 'gm_file_movement: assign_ao_control_no applies to assignment-order-like movements only' USING ERRCODE = '22023';
  END IF;
  IF v_assign AND v_row ? 'ao_control_no' THEN
    RAISE EXCEPTION 'gm_file_movement: assign_ao_control_no and a row ao_control_no cannot be combined' USING ERRCODE = '22023';
  END IF;
  v_dup_notes := p->>'dup_notes';
  v_lreason := btrim(p->>'licence_override_reason');

  -- ---- 3. lock the guard (a wait longer than 5 s raises 55P03 with nothing written) --------------------------------------
  SELECT e.status, e.detachment_id INTO v_status, v_cur_det
    FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): either way nothing is filed.
    RAISE EXCEPTION 'gm_file_movement: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- 4. the status the app read must still be the status ---------------------------------------------------------------
  IF v_status IS DISTINCT FROM (p->>'expected_status') THEN
    RETURN jsonb_build_object('status', 'conflict', 'current_status', v_status);   -- nothing was written
  END IF;

  -- ---- 4b. opt-in (bulk backfill): the guard must still have NO tracker report --------------------------------------------------
  -- A backfill documents the status the guard already holds, so two admins filing it for the same guard both pass the status compare above
  -- (the first filing keeps the status) and, with different effective dates, the duplicate check below as well. Under the guard's lock the
  -- second one finds the first one's report here. The statuses and types mirror, exactly, the app re-check in
  -- app/dashboard/admin/deployment/guard-movement/tracker/backfill-actions.ts (review_status set) and ALL_TRACKER_MOVEMENTS in
  -- tracker/categories.ts (ON_LEAVE + DISCIPLINE + OVERDUE + AWOL_NOTICE_SENT movements): keep the three in step.
  IF p->>'require_no_tracker_report' = 'true' AND EXISTS (
       SELECT 1 FROM public.guard_movement_reports r
        WHERE r.guard_id = v_guard
          AND r.review_status IN ('pending', 'needs_review', 'acknowledged', 'flagged', 'approved_back_to_duty')
          AND r.movement_type IN (
            'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave', 'on_paternity_leave', 'on_maternity_leave',
            'on_201_completion_leave', 'on_training_leave',
            'under_investigation', 'awol_confirmed', 'request_back_to_duty', 'suspended',
            'awol_unverified',
            'awol_notice_sent')) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'report_exists');   -- nothing was written
  END IF;

  -- ---- 5. duplicate under the lock ---------------------------------------------------------------------------------------
  -- ONE predicate with lib/movements/duplicate.ts findDuplicateMovement (pinned by duplicate-predicate-parity.test.ts): canonical
  -- rows only, never a cancelled or withdrawn one (Q-A), never a system-filed assignment_order / on_duty_borrowed (the roster
  -- import's returns, the stale-leave sweep's closers: DB mirror of KEEP_NON_SYSTEM_FILED_AOS_OR). Oldest wins (h17: id tiebreak).
  SELECT r.id INTO v_dup
    FROM public.guard_movement_reports r
   WHERE r.guard_id = v_guard
     AND r.movement_type = v_type
     AND r.effective_date = v_eff
     AND r.detachment_id = v_row_det
     AND r.duplicate_of IS NULL
     AND r.review_status NOT IN ('cancelled', 'withdrawn')
     AND NOT (r.submitted_by = v_system_actor AND r.movement_type IN ('assignment_order', 'on_duty_borrowed'))
   ORDER BY r.created_at, r.id
   LIMIT 1;

  -- ---- 5b. closed-store guard (#1778), AFTER the duplicate check and BEFORE the INSERT ----------------------------------------
  -- The store the guard will have is COALESCE(v_new_det, v_cur_det): a status-only filing keeps the current store. A duplicate only
  -- parks the row and writes nothing to the employee, so it is not asked. No confirm flag here: filing onto a closed store is a mistake.
  IF v_dup IS NULL THEN
    v_conf := public.gm_closed_store_conflict(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det));
    IF v_conf IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written (the INSERT has not run)
    END IF;
  END IF;

  -- ---- 5c. expired-licence duty block (plan 2026-11-17): only a filing that POSTS the guard is judged. Report mode labels every posting for the
  -- coverage count and never refuses; enforce refuses a blocked person unless a Deployment editor gave a reason (the issuer decides, never this code).
  IF v_dup IS NULL AND public.licence_is_posting(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det), false) THEN
    SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
    IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
      v_lkind := public.licence_grant_override(v_guard, v_target, COALESCE(v_new_det, v_cur_det), v_lreason, 'gm_file_movement');
    END IF;
    IF v_lstate IN ('expired', 'missing') THEN
      IF v_lkind = 'override' THEN
        v_lover := true;
      ELSIF public.licence_posting_mode() = 'enforce' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
      END IF;
    END IF;
  END IF;

  -- ---- 5d. the AO control number, AFTER every refusal (a refused filing never takes a number) and BEFORE the INSERT ----------------
  -- Serialised on the day's counter row inside _assign_ao_control_no (lock order: guard employee row -> day counter -> movement rows).
  IF v_assign THEN
    v_ao_no := public._assign_ao_control_no(v_eff);
  END IF;

  -- ---- 6. INSERT with a projection that keeps column defaults -------------------------------------------------------------
  -- jsonb_populate_record(NULL::table, ...) alone yields NULL for every omitted column and would override defaults (created_at,
  -- id, updated_at, photo_urls), so only the keys present and non-null are written.
  v_all := (SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
              FROM jsonb_each(v_row) AS e WHERE jsonb_typeof(e.value) <> 'null');
  IF v_dup IS NULL THEN
    v_all := v_all || jsonb_build_object(
      'submitted_by', v_actor, 'reviewer_id', v_actor, 'reviewed_at', now(),
      'review_status', v_review, 'applied_to_status', true,
      'prior_status', v_status, 'prior_detachment_id', v_cur_det);
    IF v_lover THEN
      v_all := v_all || jsonb_build_object('licence_override_reason', v_lreason, 'licence_override_by', v_actor, 'licence_override_at', now());   -- display only (D7)
    END IF;
  ELSE
    -- Parked: nothing applied, the employee is untouched, prior_* stay null.
    v_all := v_all || jsonb_build_object(
      'submitted_by', v_actor, 'reviewer_id', v_actor, 'reviewed_at', now(),
      'review_status', 'needs_review', 'applied_to_status', false, 'duplicate_of', v_dup);
    IF v_dup_notes IS NOT NULL THEN
      v_all := v_all || jsonb_build_object('reviewer_notes', v_dup_notes);
    END IF;
  END IF;

  -- the number is added AFTER the projection above (it rebuilds v_all from v_row), for the applied and the parked branch alike
  IF v_ao_no IS NOT NULL THEN
    v_all := v_all || jsonb_build_object('ao_control_no', v_ao_no);
  END IF;

  SELECT string_agg(quote_ident(k), ', ' ORDER BY k) INTO v_cols FROM jsonb_object_keys(v_all) AS k;
  EXECUTE format(
    'INSERT INTO public.guard_movement_reports (%1$s) SELECT %1$s FROM jsonb_populate_record(NULL::public.guard_movement_reports, $1) RETURNING id',
    v_cols)
    INTO v_id USING v_all;
  IF v_lover THEN
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, NULL, v_review, v_actor, 'deployment_editor', 'Licence override: ' || v_lreason);
  END IF;

  -- ---- 7. apply, AFTER the INSERT (awol_auto_offramp points closing_movement_id at the newest movement of the last hour) ----
  IF v_dup IS NULL THEN
    PERFORM public.licence_note_applied_op(v_id, NULL, v_guard);   -- provenance ledger: which operation made the change
    IF v_new_det IS NOT NULL THEN
      UPDATE public.employees SET status = v_target, detachment_id = v_new_det WHERE id = v_guard;
    ELSE
      UPDATE public.employees SET status = v_target WHERE id = v_guard;
    END IF;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- A zero-row UPDATE returns no error (RLS, or a trigger that returns NULL): the filing must not half-apply.
      RAISE EXCEPTION 'gm_file_movement: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'id', v_id, 'duplicate_of', v_dup, 'applied', v_dup IS NULL, 'ao_control_no', v_ao_no);
END
$function$;

REVOKE ALL ON FUNCTION public.gm_file_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_movement(jsonb) TO authenticated;
COMMENT ON FUNCTION public.gm_file_movement(jsonb) IS $cmt$Atomic admin movement filing (#1623): locks the guard employees row FOR UPDATE, compares expected_status (conflict = nothing written), checks for a duplicate (ignoring cancelled / withdrawn / system-filed AO rows), INSERTs the guard_movement_reports row and flips employees.status (+ detachment for assignment_order / on_duty_borrowed) in ONE transaction. Payload {row, expected_status, dup_notes, licence_override_reason, require_no_tracker_report (opt-in: refuses with reason report_exists when the guard already has a tracker report), assign_ao_control_no (opt-in boolean, #1751: for an assignment_order / for_interview / for_ojt filing the database assigns the day's next AO control number under the day's counter row, refused 22023 for any other type or when the row carries ao_control_no; the committed reply carries ao_control_no, null when not assigned)}; status, detachment move, review_status and RPC-owned columns are derived here, never accepted. SECURITY INVOKER (RLS judges the writes), lock_timeout 5s, EXECUTE for authenticated only.$cmt$;
