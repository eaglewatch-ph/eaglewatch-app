-- #2900 PR 2b R1-B3: a supervisor's direct insert into guard_movement_reports is stamped with the real filing time.
-- WHY. The duplicate rule names the OLDEST live twin by (created_at, id) as "the original". "gmv: insert own" lets an active supervisor insert a row directly, and created_at is a plain column
-- with a default, so a backdated created_at ('2020-01-01') would make the supervisor's row the original and push every real report behind it. The born-state trigger already runs for exactly
-- that session (a non-admin authenticated / anon insert), so it overwrites created_at with clock_timestamp() there.
-- WHAT CHANGES. Only public.guard_movement_reports_born_state_gate(): the body of 20270115100300_gm_one_open_rbtd_per_guard.sql restated, plus `NEW.created_at := clock_timestamp();` after the admin-tier early return.
-- Admins keep direct DML (their created_at is untouched) until #2900 PR 8; service_role, migrations and every SECURITY DEFINER function pass the first test as before (the import / repair paths keep their stamps).
-- No app dependency: the app never sends created_at on a supervisor insert, so this is safe to apply before or after the app deploy.
-- md5 PIN (md5(prosrc)). Before: 15feea97e0e3a8ff3ceaa75b3e4da626 (20270115100300). After: see the postcondition.
--
-- BACKOUT (owner script, ONE transaction, md5-guarded; run as the migration role): re-run the CREATE OR REPLACE of 20270115100300_gm_one_open_rbtd_per_guard.sql
-- (the guard_movement_reports_born_state_gate function, its COMMENT, REVOKE and GRANT) after checking md5(prosrc) is the one pinned in this file's postcondition.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a prelude: it raises, changing nothing, unless the function is the body of 20270115100300 (or this file's own, a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. prelude -----------------------------------------------------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc); it names no production row and holds on a from-zero replay.
DO $pre_gm_born_state_stamp$
DECLARE
  v_n int;
  v_md5 text;
BEGIN
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'guard_movement_reports_born_state_gate';
  IF v_n <> 1 OR v_md5 NOT IN ('15feea97e0e3a8ff3ceaa75b3e4da626', 'a345438b276155db42ceba6475c497cd') THEN
    RAISE EXCEPTION 'guard_movement_reports_born_state_gate: not the body of 20270115100300 (md5 %, % overloads); nothing changed', v_md5, v_n;
  END IF;
END
$pre_gm_born_state_stamp$;

-- ---- 1. the born-state gate -----------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_reports_born_state_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RETURN NEW;
  END IF;
  -- R1-B3: a supervisor's row is stamped with the real filing time, so a backdated created_at cannot make it "the original" of the duplicate rule (admins keep direct DML until #2900 PR 8)
  -- clock_timestamp(), not now(): now() is the transaction START, so a transaction that began before a twin committed but inserts after it would be stamped OLDER than that twin (R2-B1)
  NEW.created_at := clock_timestamp();
  IF NEW.review_status IS DISTINCT FROM 'pending' AND NEW.review_status IS DISTINCT FROM 'needs_review' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'a movement report must be filed as pending or needs_review';
  END IF;
  -- R3-B3: a pending row marked applied would take an applied_seq after the guard's real movement and block Deployment's revert of it.
  IF NEW.applied_to_status IS TRUE THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'a movement report cannot be filed as already applied';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_born_state_gate() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_movement_reports_born_state_gate() TO service_role;
COMMENT ON FUNCTION public.guard_movement_reports_born_state_gate() IS 'BEFORE INSERT guard (#2609 PR 3a R2-B1/B4, R3-B3; #2900 PR 2b R1-B3): a session role that is not an active admin-tier user may only insert a movement report as pending or needs_review and not already applied, else 42501, and its created_at is stamped with clock_timestamp(). SECURITY INVOKER; service_role, definer functions and repairs pass.';

-- ---- 2. postcondition: the effect, or everything rolls back ---------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, aclexplode, pg_trigger); no table rows are counted.
DO $post_gm_born_state_stamp$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_movement_reports_born_state_gate') <> 1 THEN
    v_bad := v_bad || 'guard_movement_reports_born_state_gate is missing or overloaded; ';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, md5(p.prosrc) AS m FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'guard_movement_reports_born_state_gate' LOOP
    IF r.m <> 'a345438b276155db42ceba6475c497cd' THEN v_bad := v_bad || r.sig || ' is not the new body; '; END IF;
    IF r.prosecdef THEN v_bad := v_bad || r.sig || ' became SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp']) THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or authenticated; ';
    END IF;
    IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lacks its service_role EXECUTE; '; END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.guard_movement_reports'::regclass AND tgname = 'trg_guard_movement_reports_guard_state' AND tgenabled = 'O') THEN
    v_bad := v_bad || 'trigger trg_guard_movement_reports_guard_state is missing or disabled; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'guard_movement_reports_born_state_gate postcondition failed: %', v_bad;
  END IF;
END
$post_gm_born_state_stamp$;
