-- #2900 PR 1, file A (additive; applied BEFORE the merge, the new app calls these from its first request): the helpers every movement entry point shares, the two provenance tables, and the two
-- super-admin provenance functions. Nothing existing is restated or changed.
--
--   1. _gm_require(right, guard, det): the one gate every entry point starts with. Raises 42501 unless the caller is signed in, an active user, in the admin tier (not for the
--      'supervisor_file' right, which is a supervisor's) and holds the right: 'deployment_edit' / 'section:<key>' (can_edit_admin_section; keys deployment, human-resources, manhour),
--      'super_admin' (an active super_admin), 'supervisor_file' (can_file_movement_for_guard(guard, det)). Unknown right or section key: 22023. The tier is inside because nothing in the
--      database ties a classification to an admin role (a supervisor with a leftover classification must not pass).
--   2. _gm_actor_role(request): 'supervisor' only for the request's own filing supervisor, 'cron' only for the system actor (no user, an allowlisted database role, claims absent or
--      service_role: the test materialize_one_request uses), else 'admin'. _gm_today_pht(): today in Manila. All three are owner-only: DEFINER callers run as the owner and reach them.
--   3. gm_movement_edge_allowed(type, from, to): the movement state machine as one pure predicate (the #3050 body, unchanged; no caller until a later PR).
--   4. gm_untrusted_movements, gm_link_adjudications: provenance tables, empty and enforced from PR 3-4 on. RLS on; a super admin may read; nobody writes from a session. The movement / request
--      ids are plain uuid columns (no foreign key): the record of who listed, cleared or adjudicated must outlive a deleted movement. A BEFORE DELETE trigger on guard_movement_reports refuses
--      to delete a movement whose hold is not cleared, for every writer (a Deployment editor's direct DELETE, the bulk undo), not only gm_delete_movement.
--   5. gm_clear_untrusted_movement(id, note), gm_adjudicate_request_link(request, movement, note): super admin only, a note with a visible character required, stamped with the caller.
--      The adjudication is recorded only while the request's current link is that movement ('not_linked' otherwise).
-- BACKOUT: DROP TRIGGER gm_held_movement_delete ON public.guard_movement_reports; DROP FUNCTION public.gm_guard_held_movement_delete(),
--   public.gm_adjudicate_request_link(uuid, uuid, text), public.gm_clear_untrusted_movement(uuid, text), public.gm_movement_edge_allowed(text, text, text),
--   public._gm_today_pht(), public._gm_actor_role(uuid), public._gm_require(text, uuid, uuid); DROP TABLE public.gm_link_adjudications, public.gm_untrusted_movements;
--   (after 20270122110100's functions are gone: they call _gm_require and read gm_untrusted_movements).
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); no table rows are counted.
DO $pre_gmfh$
BEGIN
  IF to_regprocedure('public.is_active_user()') IS NULL OR to_regprocedure('public.is_admin_tier()') IS NULL
     OR to_regprocedure('public.can_edit_admin_section(text)') IS NULL OR to_regprocedure('public.can_file_movement_for_guard(uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION 'gm_foundation_helpers: a helper it builds on is missing (20270121130000 / 20270118140100 not applied)';
  END IF;
END $pre_gmfh$;

-- ---- 1. _gm_require -------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._gm_require(p_right text, p_guard uuid DEFAULT NULL, p_det uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_uid uuid := auth.uid();
  v_key text := CASE WHEN p_right LIKE 'section:%' THEN substr(p_right, 9) END;
BEGIN
  IF p_right IS NULL OR NOT (p_right IN ('deployment_edit', 'super_admin', 'supervisor_file')
                             OR (v_key IS NOT NULL AND v_key IN ('deployment', 'human-resources', 'manhour'))) THEN
    RAISE EXCEPTION '_gm_require: unknown right' USING ERRCODE = '22023';
  END IF;
  IF v_uid IS NULL OR NOT COALESCE(public.is_active_user(), false) THEN
    RAISE EXCEPTION 'Not signed in or the account is not active' USING ERRCODE = '42501';
  END IF;
  IF p_right <> 'supervisor_file' AND NOT COALESCE(public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'Admin access required' USING ERRCODE = '42501';
  END IF;
  IF p_right = 'deployment_edit' AND NOT COALESCE(public.can_edit_admin_section('deployment'), false) THEN
    RAISE EXCEPTION 'Deployment edit access required' USING ERRCODE = '42501';
  ELSIF v_key IS NOT NULL AND NOT COALESCE(public.can_edit_admin_section(v_key), false) THEN
    RAISE EXCEPTION 'Section edit access required' USING ERRCODE = '42501';
  ELSIF p_right = 'super_admin' AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND p.status = 'active' AND 'super_admin' = ANY (p.roles)) THEN
    RAISE EXCEPTION 'Super admin access required' USING ERRCODE = '42501';
  ELSIF p_right = 'supervisor_file' AND NOT COALESCE(public.can_file_movement_for_guard(p_guard, p_det), false) THEN
    RAISE EXCEPTION 'Not allowed to file for this guard and detachment' USING ERRCODE = '42501';
  END IF;
END
$fn$;
COMMENT ON FUNCTION public._gm_require(text, uuid, uuid) IS
  'First statement of every movement entry point (#2900): 42501 unless signed in, active, admin tier (not for supervisor_file) and the right holds (deployment_edit, section:<deployment|human-resources|manhour>, super_admin, supervisor_file); 22023 for an unknown right. Owner only.';
REVOKE ALL ON FUNCTION public._gm_require(text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ---- 2. _gm_actor_role, _gm_today_pht ---------------------------------------------------------------------------------------------------------
-- admin-tier-ok: _gm_actor_role — 'admin' is the audit label (guard_request_audit.actor_role), not a role check; the function reads no role.
CREATE OR REPLACE FUNCTION public._gm_actor_role(p_request uuid DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_uid    uuid := auth.uid();
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  -- the database role the session really runs as: the SET ROLE name, else the login (as materialize_one_request)
  v_eff    text := coalesce(nullif(current_setting('role', true), 'none'), session_user::text);
BEGIN
  IF v_uid IS NULL THEN
    RETURN CASE WHEN v_eff IN ('service_role', 'postgres', 'supabase_admin') AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')
                THEN 'cron' ELSE 'admin' END;
  END IF;
  IF p_request IS NOT NULL AND EXISTS (SELECT 1 FROM public.guard_requests r WHERE r.id = p_request AND r.filing_supervisor_id = v_uid) THEN
    RETURN 'supervisor';
  END IF;
  RETURN 'admin';
END
$fn$;
COMMENT ON FUNCTION public._gm_actor_role(uuid) IS
  'Actor role for an audit row: supervisor only for the request''s own filing supervisor; cron only for the system actor (no user, service_role / postgres / supabase_admin, claims absent or service_role); otherwise admin. Owner only.';
REVOKE ALL ON FUNCTION public._gm_actor_role(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._gm_today_pht()
RETURNS date
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$ SELECT (now() AT TIME ZONE 'Asia/Manila')::date $fn$;
COMMENT ON FUNCTION public._gm_today_pht() IS 'Today in Manila, whatever the session time zone. Owner only.';
REVOKE ALL ON FUNCTION public._gm_today_pht() FROM PUBLIC, anon, authenticated, service_role;

-- ---- 3. gm_movement_edge_allowed (the #3050 body) -------------------------------------------------------------------------------------------------
-- Mirrors movementAllowedTransitions(type, from) in lib/movements/transitions-data.ts: the base map, request_back_to_duty and on_duty_borrowed never enter acknowledged, borrowed only for
-- on_duty_borrowed, approved_back_to_duty / back_to_duty only for request_back_to_duty, plus the two system edges (pending -> needs_review, needs_review -> borrowed). Pure, no table access.
CREATE OR REPLACE FUNCTION public.gm_movement_edge_allowed(p_type text, p_from text, p_to text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN p_to = 'acknowledged' AND p_type IN ('request_back_to_duty', 'on_duty_borrowed') THEN false
    WHEN p_to = 'borrowed' AND p_type IS DISTINCT FROM 'on_duty_borrowed' THEN false
    WHEN p_to IN ('approved_back_to_duty', 'back_to_duty') AND p_type IS DISTINCT FROM 'request_back_to_duty' THEN false
    ELSE COALESCE((p_from, p_to) IN (
         ('pending', 'acknowledged'), ('pending', 'flagged'), ('pending', 'cancelled'), ('pending', 'withdrawn'), ('pending', 'approved_back_to_duty'), ('pending', 'borrowed'),
         ('flagged', 'pending'), ('flagged', 'acknowledged'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'), ('flagged', 'approved_back_to_duty'),
         ('acknowledged', 'pending'), ('acknowledged', 'flagged'), ('acknowledged', 'cancelled'),
         ('approved_back_to_duty', 'pending'), ('approved_back_to_duty', 'cancelled'), ('approved_back_to_duty', 'back_to_duty'),
         ('back_to_duty', 'approved_back_to_duty'),
         ('deployed', 'cancelled'), ('borrowed', 'cancelled'),
         ('needs_review', 'acknowledged'), ('needs_review', 'flagged'), ('needs_review', 'pending'), ('needs_review', 'cancelled'),
         ('pending', 'needs_review'), ('needs_review', 'borrowed')), false)
  END
$function$;
REVOKE ALL ON FUNCTION public.gm_movement_edge_allowed(text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_movement_edge_allowed(text, text, text) TO service_role, authenticated;

-- ---- 4. provenance tables -------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.gm_untrusted_movements (
  movement_id uuid        PRIMARY KEY,
  reason      text        NOT NULL,
  listed_at   timestamptz NOT NULL DEFAULT now(),
  listed_by   uuid,
  cleared_at  timestamptz,
  cleared_by  uuid,
  clear_note  text
);
CREATE TABLE IF NOT EXISTS public.gm_link_adjudications (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id    uuid        NOT NULL,
  movement_id   uuid        NOT NULL,
  adjudicated_by uuid       NOT NULL,
  adjudicated_at timestamptz NOT NULL DEFAULT now(),
  note          text        NOT NULL,
  UNIQUE (request_id, movement_id)
);
CREATE INDEX IF NOT EXISTS gm_link_adjudications_movement_idx ON public.gm_link_adjudications (movement_id);
-- a movement with an uncleared hold cannot be deleted by anyone: the hold is the record that its origin is unverified (gm_delete_movement answers it earlier, with a status).
-- There is no foreign key (the records outlive the movement), so the same function also refuses an id change while a hold or an adjudication names the movement: the key a foreign key would have protected.
CREATE OR REPLACE FUNCTION public.gm_guard_held_movement_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'movement_delete_isolation: Deleting or re-keying a movement needs a READ COMMITTED transaction (an older snapshot could miss a hold committed since).';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF EXISTS (SELECT 1 FROM public.gm_untrusted_movements u WHERE u.movement_id = OLD.id) OR EXISTS (SELECT 1 FROM public.gm_link_adjudications a WHERE a.movement_id = OLD.id) THEN
      RAISE EXCEPTION 'provenance_referenced' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.gm_untrusted_movements u WHERE u.movement_id = OLD.id AND u.cleared_at IS NULL) THEN
    RAISE EXCEPTION 'provenance_unverified' USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION public.gm_guard_held_movement_delete() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS gm_held_movement_delete ON public.guard_movement_reports;
CREATE TRIGGER gm_held_movement_delete BEFORE DELETE ON public.guard_movement_reports FOR EACH ROW EXECUTE FUNCTION public.gm_guard_held_movement_delete();
DROP TRIGGER IF EXISTS gm_held_movement_rekey ON public.guard_movement_reports;
CREATE TRIGGER gm_held_movement_rekey BEFORE UPDATE OF id ON public.guard_movement_reports FOR EACH ROW WHEN (OLD.id IS DISTINCT FROM NEW.id) EXECUTE FUNCTION public.gm_guard_held_movement_delete();
-- listing a hold locks its movement (FOR KEY SHARE, as a foreign key would) and refuses a missing one: a concurrent delete then waits for the listing, and its delete trigger sees the committed hold
CREATE OR REPLACE FUNCTION public.gm_guard_hold_target_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  PERFORM 1 FROM public.guard_movement_reports r WHERE r.id = NEW.movement_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'movement_not_found' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION public.gm_guard_hold_target_lock() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS gm_hold_target_lock ON public.gm_untrusted_movements;
CREATE TRIGGER gm_hold_target_lock BEFORE INSERT ON public.gm_untrusted_movements FOR EACH ROW EXECUTE FUNCTION public.gm_guard_hold_target_lock();
ALTER TABLE public.gm_untrusted_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gm_link_adjudications ENABLE ROW LEVEL SECURITY;
-- a session reads (super admin only, by policy) and never writes: the rows are written by SECURITY DEFINER functions (owner) and the owner's seeding step
REVOKE ALL ON public.gm_untrusted_movements, public.gm_link_adjudications FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.gm_untrusted_movements, public.gm_link_adjudications TO authenticated;
DO $pol_gmfh$
BEGIN
  DROP POLICY IF EXISTS "gm_untrusted_movements: super admin read" ON public.gm_untrusted_movements;
  CREATE POLICY "gm_untrusted_movements: super admin read" ON public.gm_untrusted_movements FOR SELECT TO authenticated
    USING ((SELECT public.is_admin_tier()) AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.status = 'active' AND 'super_admin' = ANY (p.roles)));
  DROP POLICY IF EXISTS "gm_link_adjudications: super admin read" ON public.gm_link_adjudications;
  CREATE POLICY "gm_link_adjudications: super admin read" ON public.gm_link_adjudications FOR SELECT TO authenticated
    USING ((SELECT public.is_admin_tier()) AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.status = 'active' AND 'super_admin' = ANY (p.roles)));
END $pol_gmfh$;

-- ---- 5. super-admin provenance functions ----------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_clear_untrusted_movement(p_id uuid, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_rows integer;
BEGIN
  PERFORM public._gm_require('super_admin');
  IF p_id IS NULL OR p_note IS NULL OR p_note !~ '\S' THEN
    RAISE EXCEPTION 'gm_clear_untrusted_movement: a movement and a note are required' USING ERRCODE = '22023';
  END IF;
  UPDATE public.gm_untrusted_movements u SET cleared_at = now(), cleared_by = auth.uid(), clear_note = regexp_replace(p_note, '^\s+|\s+$', '', 'g') WHERE u.movement_id = p_id AND u.cleared_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN jsonb_build_object('status', CASE WHEN v_rows = 0 THEN 'not_listed' ELSE 'cleared' END);
END
$fn$;
COMMENT ON FUNCTION public.gm_clear_untrusted_movement(uuid, text) IS 'Super admin clears a movement from the untrusted list with a note (stamped with the caller). {"status":"cleared"} or "not_listed" (never listed, or already cleared). #2900 PR 1.';
REVOKE ALL ON FUNCTION public.gm_clear_untrusted_movement(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_clear_untrusted_movement(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.gm_adjudicate_request_link(p_request uuid, p_movement uuid, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_rows    integer;
  v_subject uuid;
  v_link    uuid;
BEGIN
  PERFORM public._gm_require('super_admin');
  IF p_request IS NULL OR p_movement IS NULL OR p_note IS NULL OR p_note !~ '\S' THEN
    RAISE EXCEPTION 'gm_adjudicate_request_link: a request, a movement and a note are required' USING ERRCODE = '22023';
  END IF;
  -- lock order guard (employees) -> request, as the delete and the restore: the link read below is the one a concurrent relink would change
  SELECT r.subject_guard_id INTO v_subject FROM public.guard_requests r WHERE r.id = p_request;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  PERFORM 1 FROM public.employees e WHERE e.id = v_subject FOR UPDATE;
  SELECT r.materialized_movement_id INTO v_link FROM public.guard_requests r WHERE r.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF v_link IS DISTINCT FROM p_movement THEN
    RETURN jsonb_build_object('status', 'not_linked');
  END IF;
  INSERT INTO public.gm_link_adjudications (request_id, movement_id, adjudicated_by, note) VALUES (p_request, p_movement, auth.uid(), regexp_replace(p_note, '^\s+|\s+$', '', 'g'))
  ON CONFLICT (request_id, movement_id) DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN jsonb_build_object('status', CASE WHEN v_rows = 0 THEN 'already_adjudicated' ELSE 'adjudicated' END);
END
$fn$;
COMMENT ON FUNCTION public.gm_adjudicate_request_link(uuid, uuid, text) IS 'Super admin records that a request''s link to a movement was checked and accepted, with a note (stamped with the caller). {"status":"adjudicated"} | "already_adjudicated" | "not_found" (no such request) | "not_linked" (the request does not currently link that movement; nothing written). #2900 PR 1.';
REVOKE ALL ON FUNCTION public.gm_adjudicate_request_link(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_adjudicate_request_link(uuid, uuid, text) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, privilege checks); no table rows are counted.
DO $verify_gmfh$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.pronamespace = 'public'::regnamespace
                AND p.proname IN ('_gm_require', '_gm_actor_role', '_gm_today_pht', 'gm_clear_untrusted_movement', 'gm_adjudicate_request_link', 'gm_guard_held_movement_delete', 'gm_guard_hold_target_lock')
                AND (NOT p.prosecdef OR has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('public', p.oid, 'EXECUTE') OR has_function_privilege('service_role', p.oid, 'EXECUTE')
                     OR (p.proname IN ('_gm_require', '_gm_actor_role', '_gm_today_pht', 'gm_guard_held_movement_delete', 'gm_guard_hold_target_lock') AND has_function_privilege('authenticated', p.oid, 'EXECUTE')))) THEN
    RAISE EXCEPTION 'gm_foundation_helpers: a function is not SECURITY DEFINER or has a grant it must not have';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.gm_clear_untrusted_movement(uuid, text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.gm_adjudicate_request_link(uuid, uuid, text)', 'EXECUTE')
     OR has_table_privilege('authenticated', 'public.gm_untrusted_movements', 'INSERT, UPDATE, DELETE')
     OR has_table_privilege('authenticated', 'public.gm_link_adjudications', 'INSERT, UPDATE, DELETE')
     OR has_table_privilege('anon', 'public.gm_untrusted_movements', 'SELECT') OR has_table_privilege('anon', 'public.gm_link_adjudications', 'SELECT') THEN
    RAISE EXCEPTION 'gm_foundation_helpers: function or table grants are wrong';
  END IF;
END $verify_gmfh$;
