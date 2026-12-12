-- Expired security licence: duty block, migration B (wired paths). Plan: docs/superpowers/plans/2026-11-17-licence-duty-block.md (rev 5.1), Tasks 2 and 3.
-- Depends on migration A (20261227100000_licence_posting_foundation.sql). Mode stays `report` until the owner flips it: nothing is refused anywhere
-- and every wired writer labels its postings so a posting that reaches the trigger with no grant is an unwired path (the `unlabelled_posting` count).
--
-- WHAT. (1) the owner-only table of request overrides and the atomic, validated setter + the clearing trigger on guard_requests; (2) the two public
-- reversal issuers (provenance ledger first, an optional Deployment-editor reason when there is none); (3) hr_apply_employee_posting and
-- hr_create_employee; (4) every writer of employees.status / store restated from its NEWEST body: gm_file_movement, gm_commit_transition (its
-- wrapper gm_cancel_loan_safely passes the whole payload, so it is unchanged), bulk_apply_guard_movement, bulk_undo_guard_movement_rows (+ wrapper),
-- gm_return_borrowed, cron_return_due_borrowed, apply_awol_unverified, revert_awol_unverified, gm_revert_request_restoring_guard,
-- guard_request_transition, materialize_one_request, cron_materialize_due_requests, _reseed_employees_run.
-- NOT RESTATED: guard_requests_filer_write_guard and guard_requests_seed_coguard_votes (open PR #2367 owns them); gm_restore_guard_after_request_revert
-- (callable by any admin for any guard, so it can carry no exemption: only its wrapper's issuer grants, from the ledger).
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless every function restated below is
-- exactly the body this migration was written against (or the body this file writes: a re-run). Three functions change signature (an optional trailing
-- reason): the old signature is DROPped and the new one created, never two overloads (PostgREST would see an ambiguous call); defaulted, so old
-- named-argument callers keep working. A closing DO block re-checks the effect and raises, rolling everything back, if anything is off.
-- admin-tier-ok: cron_return_due_borrowed — no caller role is checked (pg_cron / service_role only); the 'admin' literal in the body is the notification_registry.source value, not a role check.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_licence_wired$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('gm_file_movement', '930e14fcf6b0e98edd609a1b450fd043', '834c6896b08b8bcce822336eca068b10'),
    ('gm_commit_transition', '3eb65e78bf502cb18e72a2d4b312bce4', '206b63419027a400360075ccc0466a62'),
    ('bulk_apply_guard_movement', 'eb614515e570004bdb167b1637b377c2', '0e109b7616e52bc457d474de239c0b90'),
    ('bulk_undo_guard_movement_rows', '4739715e702e26397d533e6009d473ed', '3e9ae3bf1283a938d2f3a639e5b86022'),
    ('bulk_undo_guard_movement', '790c58d062f8cdeffc9afd45ce56dc89', '575d7356b487ebee299b9d35bbe145e1'),
    ('gm_return_borrowed', 'fa0d00ac871f2846b1fa85f53a168985', '8434548ed35daa9e98df7ff1cf6f070c'),
    ('cron_return_due_borrowed', '26bc2e2e802e4e48ed42e7fda75f4e6e', '50cac6d98cc1819ef5197bcfecc4fb2c'),
    ('apply_awol_unverified', '5036761e9140b45c6a5d8e96c7faa219', 'd6503e09fc3c31c2c1177295c5fcfe24'),
    ('revert_awol_unverified', '4b40c0ad0c46a56c170801cd7ba4f473', 'b7058f0ffc09fd5eec5c06465766fe4f'),
    ('gm_revert_request_restoring_guard', '83142c6d89595c2aeb54a3e4131e41aa', '35bd49ebeb7cdd65302e8dbbd260999e'),
    ('guard_request_transition', '76c3834ffc726b5cc661701ceb1a9327', 'c3bb0e29bade2edc748c81743ea2d5cd'),
    ('materialize_one_request', '0d627b63eb0fc29c9b712ed52f39b7ad', 'd57623f3a5e8ffee65593476c7af1136'),
    ('cron_materialize_due_requests', '41153e91e337387aa8a65db3d9b3141d', 'cc72674cc043501efa7d50fa2e53d6c0'),
    ('_reseed_employees_run', '0d0dc99cbbb08a1049f01016f0a97894', '6243f4e530308a7972dad49261d5959f')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'guard_licence_wired: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'guard_licence_wired: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_licence_wired$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. request overrides: owner-only table, atomic validated setter, clearing trigger (there is no function that clears)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guard_request_licence_overrides (
  request_id          uuid PRIMARY KEY REFERENCES public.guard_requests (id) ON DELETE CASCADE,
  employee_id         uuid NOT NULL,
  target_detachment_id uuid NOT NULL,
  reason              text NOT NULL CHECK (btrim(reason) <> '' AND char_length(reason) <= 500),
  actor_id            uuid NOT NULL,
  at                  timestamptz NOT NULL DEFAULT now(),
  licence_expiry_date date,
  license_generation  uuid,
  used_at             timestamptz,
  used_movement_id    uuid   -- no foreign key: a revert deletes movements
);
ALTER TABLE public.guard_request_licence_overrides ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: guard_request_licence_overrides: no role holds any privilege and there is no policy; an override authorises a posting, so it is written only by licence_request_override_set (SECURITY DEFINER, tied to the approval transaction) and read only by materialize_one_request (owner). guard_requests is admin-writable, so no column there could carry it.
REVOKE ALL ON public.guard_request_licence_overrides FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.guard_request_licence_overrides IS 'Owner-only: the Deployment editor''s reason for materializing an approved transfer onto an expired / no-date guard. One row per request, single use (used_at), bound to the employee and the destination, deleted when the request leaves approved.';

CREATE OR REPLACE FUNCTION public.licence_request_override_set(p_request_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  r        public.guard_requests%ROWTYPE;
  v_reason text := btrim(p_reason);
  e_exp    date;
  e_gen    uuid;
BEGIN
  -- every path is authorised, BEFORE the reason is looked at (an unentitled NULL / empty reason is 42501, not a no-op); a raise rolls the approval back
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_user() OR NOT public.licence_can_override() THEN
    RAISE EXCEPTION 'licence_request_override_set: not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'licence_request_override_set: the reason must be 1 to 500 characters' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM public.guard_requests g WHERE g.id = p_request_id FOR NO KEY UPDATE;
  -- the approval of THIS transaction: guard_requests_z_approval_stamp forces approved_at := now() on every entry into approved
  IF NOT FOUND OR r.status <> 'approved' OR r.request_type <> 'transfer' OR r.materialized_movement_id IS NOT NULL
     OR r.admin_assigned_detachment_id IS NULL OR r.approved_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'licence_request_override_set: the request is not an approved transfer of this transaction' USING ERRCODE = '42501';
  END IF;
  SELECT x.license_expiry_date, x.license_generation INTO e_exp, e_gen FROM public.employees x WHERE x.id = r.subject_guard_id;
  INSERT INTO public.guard_request_licence_overrides (request_id, employee_id, target_detachment_id, reason, actor_id, at, licence_expiry_date, license_generation)
  VALUES (r.id, r.subject_guard_id, r.admin_assigned_detachment_id, v_reason, (SELECT auth.uid()), now(), e_exp, e_gen)
  ON CONFLICT (request_id) DO UPDATE
    SET employee_id = EXCLUDED.employee_id, target_detachment_id = EXCLUDED.target_detachment_id, reason = EXCLUDED.reason, actor_id = EXCLUDED.actor_id,
        at = EXCLUDED.at, licence_expiry_date = EXCLUDED.licence_expiry_date, license_generation = EXCLUDED.license_generation,
        used_at = NULL, used_movement_id = NULL;
END
$$;

-- The only way a row goes: the request leaves `approved` (un-approve, cancel, a direct admin edit: that change was already authorised by the existing
-- guards and policies, this trigger only follows it). Executable by nobody, like guard_requests_seed_coguard_votes.
CREATE OR REPLACE FUNCTION public.licence_request_override_clear() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.guard_request_licence_overrides WHERE request_id = NEW.id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.licence_request_override_set(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.licence_request_override_set(uuid, text) TO authenticated;
REVOKE ALL ON FUNCTION public.licence_request_override_clear() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_requests_licence_override_clear ON public.guard_requests;
CREATE TRIGGER trg_guard_requests_licence_override_clear
  AFTER UPDATE OF status ON public.guard_requests
  FOR EACH ROW WHEN (OLD.status = 'approved' AND NEW.status IS DISTINCT FROM 'approved')
  EXECUTE FUNCTION public.licence_request_override_clear();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the public reversal issuers. Answers: 'reversal' (the core passed), 'override' (no provenance, a Deployment editor gave a valid reason),
-- 'proceed' (nothing to authorize: not a posting, not blocked, report mode, or an unentitled caller) or 'refused' (blocked person, enforce, neither).
-- Callers pass the FINAL tuple they are about to write, computed under their own locks after their own closed-store handling.
-- EXECUTE for authenticated AND service_role: the INVOKER writers keep their service_role EXECUTE, and a service-role call fails the admin-tier
-- check here and issues nothing (a no-op, not a 42501 for every guard).
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_grant_reversal(
  p_movement_id uuid, p_request_id uuid, p_employee_id uuid, p_new_status text, p_new_det uuid,
  p_reason text DEFAULT NULL, p_path text DEFAULT 'licence_grant_reversal')
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_ok    boolean;
  v_cs    text;
  v_cd    uuid;
  v_state text;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_user() OR NOT (SELECT public.is_admin_tier()) THEN
    RETURN 'proceed';
  END IF;
  v_ok := public.licence_grant_reversal_core(p_movement_id, p_request_id, p_employee_id, p_new_status, p_new_det, p_path, (SELECT auth.uid()));
  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_employee_id;
  IF NOT FOUND OR NOT public.licence_is_posting(v_cs, v_cd, p_new_status, p_new_det, false) THEN
    RETURN 'proceed';
  END IF;
  IF v_ok THEN
    RETURN 'reversal';
  END IF;
  IF public.licence_posting_mode() <> 'enforce' THEN
    RETURN 'proceed';
  END IF;
  SELECT s.state INTO v_state FROM public.licence_posting_state(p_employee_id, public.licence_posting_today()) s;
  IF v_state IS NULL OR v_state NOT IN ('expired', 'missing') THEN
    RETURN 'proceed';
  END IF;
  RETURN CASE WHEN public.licence_grant_override(p_employee_id, p_new_status, p_new_det, p_reason, p_path) = 'override' THEN 'override' ELSE 'refused' END;
END
$$;

-- For gm_revert_request_restoring_guard only: its inner gm_restore_guard_after_request_revert computes its own destination and is unchanged, so this
-- issuer derives the same FINAL tuple (permanently out: nothing; restore_det when given else the current store; an unconfirmed closed-store conflict:
-- nothing, the inner function answers store_closed and writes nothing; a confirmed one: store NULL) and calls the core with the request id.
CREATE OR REPLACE FUNCTION public.licence_grant_reversal_request(
  p_request_id uuid, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean,
  p_reason text DEFAULT NULL, p_path text DEFAULT 'licence_grant_reversal_request')
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_cs   text;
  v_cd   uuid;
  v_new  uuid;
  v_conf jsonb;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_user() OR NOT (SELECT public.is_admin_tier()) OR p_request_id IS NULL OR p_guard_id IS NULL THEN
    RETURN 'proceed';
  END IF;
  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;   -- guard first, the order of every writer
  IF NOT FOUND OR public.is_permanent_out_status(v_cs) THEN
    RETURN 'proceed';
  END IF;
  v_new := CASE WHEN COALESCE(p_restore_det_given, false) THEN p_restore_det ELSE v_cd END;
  v_conf := public.gm_closed_store_conflict(v_cs, v_cd, 'on_duty', v_new);
  IF v_conf IS NOT NULL THEN
    IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
      RETURN 'proceed';
    END IF;
    v_new := NULL;
  END IF;
  RETURN public.licence_grant_reversal(NULL, p_request_id, p_guard_id, 'on_duty', v_new, p_reason, p_path);
END
$$;
REVOKE ALL ON FUNCTION public.licence_grant_reversal(uuid, uuid, uuid, text, uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.licence_grant_reversal(uuid, uuid, uuid, text, uuid, text, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_grant_reversal_request(uuid, uuid, uuid, boolean, boolean, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.licence_grant_reversal_request(uuid, uuid, uuid, boolean, boolean, text, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. HR: atomic posting RPCs (the HR edit and create were separate, non-atomic writes)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- p_patch may carry only status and detachment_id (absent keys are preserved: the SET is built from the present keys only); p_expected MUST carry both
-- stored values. Not a posting (off duty, NULL store, unchanged store, a non-posted target): written, no authorization asked. A posting is labelled in
-- BOTH modes (report: the log says which path, not 'trigger'); enforce refuses a blocked person without a valid override reason.
CREATE OR REPLACE FUNCTION public.hr_apply_employee_posting(p_employee_id uuid, p_patch jsonb, p_expected jsonb, p_override_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp SET lock_timeout = '5s'
AS $$
DECLARE
  v_key    text;
  v_cs     text;
  v_cd     uuid;
  v_ns     text;
  v_nd     uuid;
  v_conf   jsonb;
  v_lstate text;
  v_ldate  date;
  v_kind   text;
  v_rows   integer;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'hr_apply_employee_posting: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_employee_id IS NULL OR p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' OR p_expected IS NULL OR jsonb_typeof(p_expected) <> 'object' THEN
    RAISE EXCEPTION 'hr_apply_employee_posting: employee, patch and expected are required' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_patch) AS k WHERE k <> ALL (ARRAY['status', 'detachment_id']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'hr_apply_employee_posting: patch key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;
  IF NOT (p_expected ? 'status' AND p_expected ? 'detachment_id') THEN
    RAISE EXCEPTION 'hr_apply_employee_posting: expected must carry the stored status and detachment_id' USING ERRCODE = '22023';
  END IF;
  IF NOT (p_patch ? 'status' OR p_patch ? 'detachment_id') THEN
    RETURN jsonb_build_object('status', 'committed', 'changed', false);
  END IF;

  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_employee_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'hr_apply_employee_posting: the employee record was not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_cs IS DISTINCT FROM (p_expected->>'status') OR v_cd IS DISTINCT FROM (p_expected->>'detachment_id')::uuid THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'employee_changed', 'current_status', v_cs, 'current_detachment_id', v_cd);   -- a concurrent transfer is never overwritten
  END IF;

  v_ns := CASE WHEN p_patch ? 'status' THEN p_patch->>'status' ELSE v_cs END;
  v_nd := CASE WHEN p_patch ? 'detachment_id' THEN (p_patch->>'detachment_id')::uuid ELSE v_cd END;
  v_conf := public.gm_closed_store_conflict(v_cs, v_cd, v_ns, v_nd);
  IF v_conf IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;
  END IF;

  IF public.licence_is_posting(v_cs, v_cd, v_ns, v_nd, false) THEN
    SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(p_employee_id, public.licence_posting_today()) s;
    IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
      v_kind := public.licence_grant_override(p_employee_id, v_ns, v_nd, p_override_reason, 'hr_apply_employee_posting');
    END IF;
    IF v_lstate IN ('expired', 'missing') AND v_kind IS DISTINCT FROM 'override' AND public.licence_posting_mode() = 'enforce' THEN
      RETURN jsonb_build_object('status', 'licence_blocked', 'state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());
    END IF;
  END IF;

  IF p_patch ? 'status' AND p_patch ? 'detachment_id' THEN
    UPDATE public.employees SET status = v_ns, detachment_id = v_nd WHERE id = p_employee_id;
  ELSIF p_patch ? 'status' THEN
    UPDATE public.employees SET status = v_ns WHERE id = p_employee_id;   -- never writes detachment_id
  ELSE
    UPDATE public.employees SET detachment_id = v_nd WHERE id = p_employee_id;
  END IF;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'hr_apply_employee_posting: the employee record was not updated' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object('status', 'committed', 'changed', true, 'employee_status', v_ns, 'detachment_id', v_nd);
END
$$;

-- One transaction: gate, key check against the live columns, the licence check on the ROW's own type / placeholder / licence date, then the INSERT with
-- an explicit column list. Constraint violations (23505 on the guard code, ...) propagate with their SQLSTATE.
CREATE OR REPLACE FUNCTION public.hr_create_employee(p_row jsonb, p_override_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp SET lock_timeout = '5s'
AS $$
DECLARE
  v_key    text;
  v_id     uuid := gen_random_uuid();
  v_status text;
  v_det    uuid;
  v_lstate text;
  v_exp    date;
  v_kind   text;
  v_cols   text;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'hr_create_employee: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_row IS NULL OR jsonb_typeof(p_row) <> 'object' OR p_row = '{}'::jsonb THEN
    RAISE EXCEPTION 'hr_create_employee: row must be a non-empty JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_row) AS k
   WHERE k IN ('id', 'created_at', 'updated_at')
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.employees'::regclass AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped)
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'hr_create_employee: "%" is not a writable column of employees', v_key USING ERRCODE = '22023';
  END IF;
  v_status := p_row->>'status';
  v_det    := nullif(p_row->>'detachment_id', '')::uuid;
  v_exp    := nullif(p_row->>'license_expiry_date', '')::date;

  IF public.licence_is_posting(NULL, NULL, v_status, v_det, true) THEN
    v_lstate := public.licence_posting_verdict(NULL, p_row->>'employee_type', COALESCE((p_row->>'is_placeholder')::boolean, false), v_exp, public.licence_posting_today());
    IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
      v_kind := public.licence_grant_override(v_id, v_status, v_det, p_override_reason, 'hr_create_employee');
    END IF;
    IF v_lstate IN ('expired', 'missing') AND v_kind IS DISTINCT FROM 'override' AND public.licence_posting_mode() = 'enforce' THEN
      RETURN jsonb_build_object('status', 'licence_blocked', 'state', v_lstate, 'licence_expiry_date', v_exp, 'can_override', public.licence_can_override());   -- nothing inserted
    END IF;
  END IF;

  SELECT string_agg(quote_ident(k), ', ' ORDER BY k) INTO v_cols FROM jsonb_object_keys(p_row) AS k;
  EXECUTE format(
    'INSERT INTO public.employees (id, %1$s) SELECT $2, %1$s FROM jsonb_populate_record(NULL::public.employees, $1)', v_cols)
    USING p_row, v_id;
  RETURN jsonb_build_object('status', 'committed', 'id', v_id, 'employee_status', v_status, 'detachment_id', v_det);
END
$$;
REVOKE ALL ON FUNCTION public.hr_apply_employee_posting(uuid, jsonb, jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.hr_apply_employee_posting(uuid, jsonb, jsonb, text) TO authenticated;
REVOKE ALL ON FUNCTION public.hr_create_employee(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.hr_create_employee(jsonb, text) TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. restated writers (each from its NEWEST live body, function-level SETs carried, ACL and COMMENT re-asserted)
-- ---------------------------------------------------------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean);
DROP FUNCTION IF EXISTS public.gm_return_borrowed(uuid, boolean);
DROP FUNCTION IF EXISTS public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean);

CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  v_top_allowed  constant text[] := ARRAY['row', 'expected_status', 'dup_notes', 'licence_override_reason'];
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

  RETURN jsonb_build_object('status', 'committed', 'id', v_id, 'duplicate_of', v_dup, 'applied', v_dup IS NULL);
END
$function$;

REVOKE ALL ON FUNCTION public.gm_file_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_movement(jsonb) TO authenticated;
COMMENT ON FUNCTION public.gm_file_movement(jsonb) IS $cmt$Atomic admin movement filing (#1623): locks the guard employees row FOR UPDATE, compares expected_status (conflict = nothing written), checks for a duplicate (ignoring cancelled / withdrawn / system-filed AO rows), INSERTs the guard_movement_reports row and flips employees.status (+ detachment for assignment_order / on_duty_borrowed) in ONE transaction. Payload {row, expected_status, dup_notes}; status, detachment move, review_status and RPC-owned columns are derived here, never accepted. SECURITY INVOKER (RLS judges the writes), lock_timeout 5s, EXECUTE for authenticated only.$cmt$;

CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id',
                                         'unassign_if_store_closed', 'licence_override_reason'];
  v_allowed_audit constant text[] := ARRAY['from_status', 'to_status', 'actor_id', 'actor_role', 'reason'];
  v_id      uuid;
  v_from    text;
  v_emp     jsonb;
  v_linked  jsonb;
  v_audit   jsonb;
  v_laudit  jsonb;
  v_lid     uuid;
  v_chk     record;
  v_key     text;
  v_rows    integer;
  v_cur_status text;
  v_cur_det    uuid;
  v_link_result text := NULL;
  v_to         text;
  v_unassign   boolean := false;
  v_conf       jsonb;
  v_unassigned uuid := NULL;      -- the closed store the guard was unassigned from (flag honored)
  v_reverting  boolean := false;
  v_lreason    text;
  v_lstate     text;
  v_ldate      date;
  v_lres       text;
  v_lover      boolean := false;
  v_fstatus    text;
  v_fdet       uuid;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_id     := (p->>'id')::uuid;
  v_from   := p->>'from';
  v_emp    := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_linked := CASE WHEN jsonb_typeof(p->'linked') = 'object' THEN p->'linked' END;
  v_audit  := p->'audit';
  v_laudit := v_linked->'audit';
  v_lid    := (v_linked->>'id')::uuid;

  IF v_id IS NULL OR v_from IS NULL OR jsonb_typeof(p->'update') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: id, from, update and audit are required' USING ERRCODE = '22023';
  END IF;
  IF v_emp IS NOT NULL AND (v_emp->>'id') IS NULL THEN
    RAISE EXCEPTION 'gm_commit_transition: employee.id is required' USING ERRCODE = '22023';
  END IF;
  IF v_linked IS NOT NULL THEN
    IF v_lid IS NULL OR jsonb_typeof(v_linked->'update') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_laudit) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'gm_commit_transition: linked needs id, update and audit' USING ERRCODE = '22023';
    END IF;
    IF v_lid = v_id THEN
      RAISE EXCEPTION 'gm_commit_transition: linked movement cannot be the movement itself' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Employee / audit key allowlists (the movement `update` allowlist lives in gm_apply_update), checked before any write.
  FOR v_chk IN
    SELECT * FROM (VALUES
      ('employee key', v_emp,    v_allowed_employee),
      ('audit key',    v_audit,  v_allowed_audit),
      ('audit key',    v_laudit, v_allowed_audit)
    ) AS t(what, obj, allowed) WHERE obj IS NOT NULL
  LOOP
    SELECT k INTO v_key FROM jsonb_object_keys(v_chk.obj) AS k WHERE k <> ALL (v_chk.allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_commit_transition: % "%" is not allowed', v_chk.what, v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- 0. the guard's row lock FIRST (employees -> movement -> linked), then the stale-guard compares ----------------------
  -- For EVERY payload with an employee patch (apply and revert), so a concurrent apply / return and a revert of the same movement
  -- lock in the same order. The compares run only for the keys PRESENT (a revert patch carries none); nothing is written yet.
  IF v_emp IS NOT NULL THEN
    SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det
      FROM public.employees e WHERE e.id = (v_emp->>'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    IF (v_emp ? 'expected_status' AND v_cur_status IS DISTINCT FROM (v_emp->>'expected_status'))
       OR (v_emp ? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM (v_emp->>'expected_detachment_id')::uuid) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status',
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;

    -- ---- 0b. closed-store guard (#1778): would this patch NEWLY put a working guard on a terminated store? --------------------
    -- Under the guard's row lock, before anything is written. The flag is parsed here (22P02 on junk, before any write) and honored
    -- ONLY on a reverting transition (the isRevertingTransition edges); on anything else the refusal stands.
    v_unassign := COALESCE((v_emp->>'unassign_if_store_closed')::boolean, false);
    v_to := p->'update'->>'review_status';
    -- COALESCE: an update without review_status (a notes-only edit) leaves v_to NULL, the IN list then answers NULL, and a NULL here
    -- would make `IF NOT v_unassign` below skip the refusal (fail OPEN). No target status is never a reverting transition.
    v_reverting := COALESCE((v_from, v_to) IN (
      ('acknowledged', 'cancelled'), ('acknowledged', 'pending'),
      ('flagged', 'pending'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'),
      ('deployed', 'cancelled'), ('borrowed', 'cancelled')), false);
    v_unassign := v_unassign AND v_reverting;
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det,
      CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END,
      CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END);
    IF v_conf IS NOT NULL THEN
      IF NOT v_unassign THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;   -- confirmed: restore the status, leave the guard without a store
    END IF;

    -- ---- 0c. expired-licence duty block (plan 2026-11-17). The FINAL tuple is known here (after the closed-store handling), nothing is written yet.
    -- A reverting edge is a reversal: the issuer checks the provenance ledger (never this movement row, which an admin can write) and, with no
    -- provenance, lets a Deployment editor complete it with a reason. Any other edge that posts the guard is judged like a fresh filing.
    v_lreason := btrim(v_emp->>'licence_override_reason');
    v_fstatus := CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END;
    v_fdet    := CASE WHEN v_unassigned IS NOT NULL THEN NULL
                      WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END;
    IF v_reverting THEN
      v_lres := public.licence_grant_reversal(v_id, NULL, (v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
      IF v_lres = 'refused' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
      END IF;
      v_lover := v_lres = 'override';
    ELSIF public.licence_is_posting(v_cur_status, v_cur_det, v_fstatus, v_fdet, false) THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
      IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
        v_lres := public.licence_grant_override((v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
      END IF;
      IF v_lstate IN ('expired', 'missing') THEN
        IF v_lres = 'override' THEN
          v_lover := true;
        ELSIF public.licence_posting_mode() = 'enforce' THEN
          SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
          RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
        END IF;
      END IF;
    END IF;
  END IF;

  -- ---- 1. the guarded (optimistic-lock) UPDATE of the movement ---------------------------------------------------------
  IF public.gm_apply_update(v_id, v_from, p->'update') = 0 THEN
    RETURN jsonb_build_object('status', 'conflict');   -- nothing else was written
  END IF;

  -- ---- 2. the employee flip / revert (the row is already locked by step 0; any failure here rolls step 1 back) --------------
  IF v_emp IS NOT NULL THEN
    -- NB: this UPDATE always lists detachment_id in SET (unchanged value when the key is absent), so any future
    -- `UPDATE OF detachment_id` trigger on employees would fire on every status-only transition. None exists today.
    IF NOT v_reverting THEN
      PERFORM public.licence_note_applied_op(v_id, NULL, (v_emp->>'id')::uuid);   -- provenance ledger: which operation made the change
    END IF;
    UPDATE public.employees e SET
      status        = CASE WHEN v_emp ? 'status'        THEN v_emp->>'status'                   ELSE e.status END,
      detachment_id = CASE WHEN v_unassigned IS NOT NULL      THEN NULL
                           WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
    WHERE e.id = (v_emp->>'id')::uuid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Missing guard OR an RLS refusal (a 0-row UPDATE never says which): either way the transition must not half-apply.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- ---- 3. the linked RBTD walk-back (AO cancel): 0 rows is a result, not an error --------------------------------------
  IF v_linked IS NOT NULL THEN
    IF public.gm_apply_update(v_lid, 'back_to_duty', v_linked->'update') = 0 THEN
      v_link_result := 'not_found';
    ELSE
      v_link_result := 'updated';
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (v_lid, v_laudit->>'from_status', v_laudit->>'to_status', (v_laudit->>'actor_id')::uuid,
              v_laudit->>'actor_role', v_laudit->>'reason');
    END IF;
  END IF;

  -- ---- 4. the parent's transition-audit row, same transaction ----------------------------------------------------------
  INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid,
          v_audit->>'actor_role',
          CASE WHEN v_lover AND v_reverting THEN concat_ws(' ', v_audit->>'reason', 'Licence override: ' || v_lreason) ELSE v_audit->>'reason' END);
  IF v_lover AND NOT v_reverting THEN
    UPDATE public.guard_movement_reports SET licence_override_reason = v_lreason, licence_override_by = auth.uid(), licence_override_at = now() WHERE id = v_id;   -- display only (D7)
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid, v_audit->>'actor_role', 'Licence override: ' || v_lreason);
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result)
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
END
$function$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO service_role, authenticated;

CREATE OR REPLACE FUNCTION public.bulk_apply_guard_movement(p_guard_ids uuid[], p_movement_type text, p_effective_date date, p_reason text, p_detachment_id uuid, p_expected_return date)
 RETURNS TABLE(o_guard_id uuid, o_movement_id uuid, o_applied boolean, o_skip_reason text, o_episode_closed_id uuid)
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_actor       uuid := auth.uid();
  v_terminal    text[] := array['resigned','dismissed','backout','awol_permanent','deceased'];
  v_leave_from  text[] := array['on_duty','issued_assignment_order','reserve','floating','quarantine','on_lockdown','no_transportation'];
  v_assignable  text[] := array['on_duty','for_interview','for_ojt','new_guard','reserve'];
  v_requires_end boolean := p_movement_type in
    ('suspended','under_investigation','on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave');
  v_target      text := case when p_movement_type = 'assignment_order' then 'on_duty' else p_movement_type end;
  g       uuid;
  v_status text;
  v_det   uuid;
  v_legal boolean;
  v_dup   uuid;
  v_block boolean;
  v_eff_det uuid;
  v_epi   uuid;
  v_new   uuid;
  v_locked uuid[];
  v_stores uuid[];
  v_prev_lt text;
  v_conf  jsonb;
  v_lstate text;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  if p_movement_type not in
    ('resigned','dismissed','backout','assignment_order','suspended','under_investigation',
     'on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
  then raise exception 'movement type % not allowed for bulk apply', p_movement_type; end if;

  if coalesce(array_length(p_guard_ids, 1), 0) > 200 then
    raise exception 'too many guards (%) -- refine the filter to <= 200', array_length(p_guard_ids, 1);
  end if;
  if p_movement_type = 'assignment_order' and p_detachment_id is null then
    raise exception 'assignment_order requires a target detachment';
  end if;
  if v_requires_end and p_expected_return is null then
    raise exception 'this movement type requires an end date';
  end if;
  if p_expected_return is not null and p_expected_return < p_effective_date then
    raise exception 'end date must be on or after the effective date';
  end if;

  -- X1: lock every guard of this call in employees.id order BEFORE any per-row work (the order bulk_undo_guard_movement uses; the loop below
  -- keeps the caller's array order for processing and results). A guard the caller cannot see (RLS) is simply not locked, as before.
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id = any(p_guard_ids)
           order by e.id for update) e;

  -- 3b-1: then the store the per-row check can lock (an assignment order's target), in id order, so the lock order is guard -> store like every
  -- other writer. Bounded to 5s for this one statement (restored right after): a store held by a termination in flight fails the whole call with
  -- 55P03 (nothing applied) instead of queueing without limit.
  v_stores := case when p_movement_type = 'assignment_order' and p_detachment_id is not null and coalesce(array_length(p_guard_ids, 1), 0) > 0
                   then array[p_detachment_id] else '{}'::uuid[] end;
  if cardinality(v_stores) > 0 then
    v_prev_lt := current_setting('lock_timeout');
    perform set_config('lock_timeout', '5s', true);
    perform 1 from public.detachments d where d.id = any(v_stores) order by d.id for share;
    perform set_config('lock_timeout', v_prev_lt, true);
  end if;

  foreach g in array p_guard_ids loop
    select e.status, e.detachment_id into v_status, v_det
      from public.employees e where e.id = g for update;

    -- A guard that is visible now but was not locked above (it appeared between the pre-lock and this statement) is refused: no unlocked-order lock.
    if found and g <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk apply: guard changed during the call, reload and try again';
    end if;

    if not found then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'not_found'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if v_status = any(v_terminal) then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'terminal'; o_episode_closed_id := null;
      return next; continue;
    end if;

    v_legal := case
      when p_movement_type = 'assignment_order' then v_status = any(v_assignable)
      when p_movement_type in ('on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
        then v_status = any(v_leave_from)
      when p_movement_type in ('suspended','under_investigation') then v_status <> p_movement_type
      else true   -- offboarding: any non-terminal
    end;
    if not v_legal then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'illegal:' || v_status; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then v_eff_det := p_detachment_id; else v_eff_det := v_det; end if;
    if v_eff_det is null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'no_detachment'; o_episode_closed_id := null;
      return next; continue;
    end if;

    select r.id into v_dup
      from public.guard_movement_reports r
     where r.guard_id = g and r.movement_type = p_movement_type
       and r.effective_date = p_effective_date and r.detachment_id = v_eff_det
       and r.duplicate_of is null
     order by r.created_at asc limit 1;
    if v_dup is not null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'duplicate'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then
      select public.has_blocking_tag(g) into v_block;
      if v_block then
        o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'blocking_tag'; o_episode_closed_id := null;
        return next; continue;
      end if;
    end if;

    -- expired-licence duty block: only a row that POSTS the guard is judged (a guard already on duty at the target store is a no-change, not skipped).
    -- A blocked person is skipped (nothing written), never an error for the batch; no bulk override. Report mode labels every posting.
    if p_movement_type = 'assignment_order' and public.licence_is_posting(v_status, v_det, 'on_duty', p_detachment_id, false) then
      select s.state into v_lstate from public.licence_posting_state(g, public.licence_posting_today()) s;
      if public.licence_posting_mode() = 'enforce' and v_lstate in ('expired', 'missing') then
        o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'licence_' || v_lstate; o_episode_closed_id := null;
        return next; continue;
      elsif public.licence_posting_mode() = 'report' then
        perform public.licence_grant_override(g, 'on_duty', p_detachment_id, null, 'bulk_apply_guard_movement');
      end if;
    end if;

    -- 3b-1: would this write NEWLY put the guard on a terminated store? Then nothing is written for this row (no movement, no employee update).
    v_conf := public.gm_closed_store_conflict(v_status, v_det, v_target, v_eff_det);
    if v_conf is not null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'store_closed'; o_episode_closed_id := null;
      return next; continue;
    end if;

    -- For offboarding, capture the open episode the status flip will CLOSE,
    -- so undo can reopen it (the lifecycle trigger would otherwise leave it
    -- closed + create a spurious new open episode).
    v_epi := null;
    if v_target = any(v_terminal) then
      select ep.id into v_epi from public.employee_employment_episodes ep
       where ep.employee_id = g and ep.exit_reason is null limit 1;
    end if;

    insert into public.guard_movement_reports (
      guard_id, movement_type, detachment_id, effective_date, expected_return,
      submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
      prior_status, prior_detachment_id, reviewer_notes
    ) values (
      g, p_movement_type, v_eff_det, p_effective_date,
      case when v_requires_end then p_expected_return else null end,
      v_actor, 'acknowledged', v_actor, now(), true,
      v_status, v_det, p_reason
    ) returning id into v_new;

    perform public.licence_note_applied_op(v_new, null, g);   -- provenance ledger (exits included): which operation made the change
    if p_movement_type = 'assignment_order' then
      update public.employees set status = 'on_duty', detachment_id = p_detachment_id where id = g;
    else
      update public.employees set status = v_target where id = g;
    end if;

    o_guard_id := g; o_movement_id := v_new; o_applied := true; o_skip_reason := null; o_episode_closed_id := v_epi;
    return next;
  end loop;
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement_rows(p_movement_ids uuid[], p_episode_ids uuid[], p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS TABLE(o_movement_id uuid, o_undone boolean, o_skip_reason text, o_unassigned boolean, o_closed_store_id uuid, o_guard_id uuid)
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_actor uuid := auth.uid();
  i int;
  v_mid uuid;
  v_epi uuid;
  v_guard uuid;
  v_prior_status text;
  v_prior_det uuid;
  v_mtype text;
  v_locked uuid[];
  v_stores uuid[];
  v_prev_lt text;
  v_cur_status text;
  v_cur_det uuid;
  v_conf jsonb;
  v_unassign boolean := coalesce(p_unassign_if_store_closed, false);
  v_lres text;
  v_fdet uuid;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  -- #1713: lock every guard this call can touch, in id order, BEFORE any movement row (the employee-then-movement order of every other writer).
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r where r.id = any(p_movement_ids))
           order by e.id for update) e;

  -- 3b-1: then the old stores the per-row check can lock, in id order (guard -> store -> movement, as every writer). The prior store of an
  -- assignment order is the one that would be restored; a guard who is permanently out and still names a store is the legacy arm of the check.
  -- Bounded to 5s for this one statement (restored right after): a store held by a termination in flight fails the whole call with 55P03.
  select array_agg(distinct s.det) into v_stores
    from (select r.prior_detachment_id as det
            from public.guard_movement_reports r
           where r.id = any(p_movement_ids) and r.movement_type = 'assignment_order' and r.review_status = 'acknowledged'
             and r.applied_to_status = true and r.prior_status is not null and r.prior_detachment_id is not null
          union
          select e.detachment_id
            from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r
                           where r.id = any(p_movement_ids) and r.review_status = 'acknowledged' and r.applied_to_status = true and r.prior_status is not null)
             and e.detachment_id is not null and public.is_permanent_out_status(e.status)) s;
  if cardinality(v_stores) > 0 then
    v_prev_lt := current_setting('lock_timeout');
    perform set_config('lock_timeout', '5s', true);
    perform 1 from public.detachments d where d.id = any(v_stores) order by d.id for share;
    perform set_config('lock_timeout', v_prev_lt, true);
  end if;

  for i in 1 .. coalesce(array_length(p_movement_ids, 1), 0) loop
    v_mid := p_movement_ids[i];
    v_epi := p_episode_ids[i];
    o_movement_id := v_mid; o_undone := false; o_skip_reason := null; o_unassigned := false; o_closed_store_id := null; o_guard_id := null;

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type
      into v_guard, v_prior_status, v_prior_det, v_mtype
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then
      o_skip_reason := 'not_undoable';
      return next; continue;
    end if;
    o_guard_id := v_guard;   -- the movement row is deleted below, so the caller's audit trail needs the guard from here (R1-F2)

    -- A guard that was not locked above (edited between the read and this lock) is refused: never lock an employee after a movement.
    if v_guard is not null and v_guard <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk undo: movement changed during the call, reload and try again';
    end if;

    -- Would restoring prior_status (and, for an assignment order, the prior store) NEWLY put the guard on a terminated store?
    v_conf := null;
    if v_prior_status is not null then
      select e.status, e.detachment_id into v_cur_status, v_cur_det from public.employees e where e.id = v_guard;
      v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, v_prior_status,
                                                case when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end);
    end if;
    if v_conf is not null then
      o_closed_store_id := (v_conf->>'detachment_id')::uuid;
      if not v_unassign then
        -- nothing is changed for this row: no employee write, no episode repair, no movement delete
        o_skip_reason := 'store_closed';
        return next; continue;
      end if;
      o_unassigned := true;
    end if;

    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only (never from the movement row). A blocked person
    -- with no provenance and no valid batch reason is skipped (nothing written for the row), never an error for the batch.
    if v_prior_status is not null then
      v_fdet := case when o_unassigned then null when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end;
      v_lres := public.licence_grant_reversal(v_mid, null, v_guard, v_prior_status, v_fdet, p_licence_override_reason, 'bulk_undo_guard_movement_rows');
      if v_lres = 'refused' then
        o_unassigned := false;
        o_skip_reason := 'licence_blocked';
        return next; continue;
      end if;
    end if;

    if v_prior_status is not null then
      if o_unassigned then
        update public.employees set status = v_prior_status, detachment_id = null where id = v_guard;
      elsif v_mtype = 'assignment_order' then
        update public.employees set status = v_prior_status, detachment_id = v_prior_det where id = v_guard;
      else
        update public.employees set status = v_prior_status where id = v_guard;
      end if;
    end if;

    if v_epi is not null then
      delete from public.employee_employment_episodes
       where employee_id = v_guard and exit_reason is null;
      update public.employee_employment_episodes
         set exit_reason = null, end_date = null, detachment_id = null, position = null,
             exit_sub_reason = null, exit_movement_id = null
       where id = v_epi;
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    o_undone := true;
    return next;
  end loop;
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) TO service_role, authenticated;
COMMENT ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) IS $cmt$Bulk undo with a per-row answer (#1778, PR 3b-1): guards locked in id order first, then the old stores (bounded 5s share lock), then each movement. A row whose restore would newly put a guard on a terminated store is refused (o_skip_reason store_closed, nothing changed for it) unless p_unassign_if_store_closed, which restores the status with no store (o_unassigned). 55000 for a movement whose guard changed during the call (never 40001). SECURITY INVOKER.$cmt$;

CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement(p_movement_ids uuid[], p_episode_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_undone int;
  v_closed int;
  v_licence int;
begin
  select count(*) filter (where r.o_undone), count(*) filter (where r.o_skip_reason = 'store_closed'), count(*) filter (where r.o_skip_reason = 'licence_blocked')
    into v_undone, v_closed, v_licence
    from public.bulk_undo_guard_movement_rows(p_movement_ids, p_episode_ids, false) r;
  if v_closed > 0 then
    -- the legacy contract never reports a closed-store skip as success: roll the whole call back
    raise exception 'bulk_undo_guard_movement: % undo(s) refused because the old store has closed; update the app or undo them one at a time', v_closed
      using errcode = 'P0001';
  end if;
  if v_licence > 0 then
    -- the legacy contract never reports a licence skip as success either: roll the whole call back
    raise exception 'Licence expired: % undo(s) cannot be proven and were refused; a Deployment editor can undo them with a reason', v_licence
      using errcode = 'EWL01';
  end if;
  return coalesce(v_undone, 0);
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement(uuid[],uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement(uuid[],uuid[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.gm_return_borrowed(p_movement_id uuid, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_actor      uuid;
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_m          record;
  v_open       integer := 0;
  v_l          record;
  v_conf       jsonb;
  v_unassigned uuid;
  v_dest       uuid;
  v_rows       integer;
  v_hwm        bigint;
  v_n          integer;
  v_link       bigint;
  v_flip       boolean;
  v_lres       text;
  v_lstate     text;
  v_ldate      date;
BEGIN
  -- ---- a. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_return_borrowed: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_movement_id IS NULL THEN
    RAISE EXCEPTION 'gm_return_borrowed: p_movement_id is required' USING ERRCODE = '22023';
  END IF;

  -- ---- b. plain read of the guard id (no lock yet): the guard row must be locked BEFORE any loan, the order every writer uses --
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_movement_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RETURN jsonb_build_object('status', 'not_borrowed');   -- no such loan (3a raised P0002): nothing was written
  END IF;

  -- ---- c. locks: the guard, then the guard's open loans in id order, then the target loan ----------------------------------
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): nothing was written.
    RAISE EXCEPTION 'gm_return_borrowed: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  FOR v_l IN
    SELECT m.id
      FROM public.guard_movement_reports m
     WHERE m.guard_id = v_guard AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
     ORDER BY m.id
       FOR UPDATE
  LOOP
    v_open := v_open + 1;
  END LOOP;

  SELECT m.guard_id, m.movement_type, m.review_status, m.returned_at, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
    INTO v_m FROM public.guard_movement_reports m WHERE m.id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- d. re-verified under the locks --------------------------------------------------------------------------------------
  IF v_m.guard_id IS DISTINCT FROM v_guard OR v_m.movement_type IS DISTINCT FROM 'on_duty_borrowed'
     OR v_m.review_status IS DISTINCT FROM 'borrowed' THEN
    RETURN jsonb_build_object('status', 'not_borrowed');
  END IF;
  IF v_m.returned_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'already_returned', 'guard_id', v_guard);   -- the idempotent double click
  END IF;
  IF v_open >= 2 THEN
    RETURN jsonb_build_object('status', 'other_open_loan', 'open_loans', v_open);   -- nothing was written, no timestamp was read
  END IF;

  -- ---- e. the sole open loan, restorable (O20 (b) + (c)) -----------------------------------------------------------------------
  IF v_m.prior_status IS NOT NULL AND v_m.prior_status <> 'borrowed'
     AND v_cur_status = 'borrowed'
     AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_m.borrowed_to_detachment_id, v_m.prior_detachment_id) THEN
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_m.prior_detachment_id);
    IF v_conf IS NOT NULL THEN
      IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;
    END IF;
    v_dest := CASE WHEN v_unassigned IS NOT NULL THEN NULL ELSE v_m.prior_detachment_id END;

    -- #1908: the exact link to the status-history row THIS update writes. The guard row is locked (c), so no other transaction can add an audit row of
    -- this guard: the high-water mark read now bounds exactly the rows the UPDATE below writes (earlier flips of this transaction are below it).
    -- expired-licence duty block: the return is a reversal, proven from the provenance ledger only (the loan row proves nothing: an admin can write it).
    -- The FINAL tuple (a confirmed closed-store unassign arrives as NULL store) is what the issuer authorizes.
    v_lres := public.licence_grant_reversal(p_movement_id, NULL, v_guard, 'on_duty', v_dest, p_licence_override_reason, 'gm_return_borrowed');
    IF v_lres = 'refused' THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
    END IF;
    IF v_lres = 'override' THEN
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (p_movement_id, 'borrowed', 'returned', v_actor, 'deployment_editor', 'Licence override: ' || btrim(p_licence_override_reason));
    END IF;

    SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = v_guard;
    UPDATE public.employees e SET status = 'on_duty', detachment_id = v_dest WHERE e.id = v_guard;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    SELECT count(*)::integer, min(a.id), bool_and(a.old_status IS NOT DISTINCT FROM 'borrowed' AND a.new_status IS NOT DISTINCT FROM 'on_duty')
      INTO v_n, v_link, v_flip
      FROM public.employees_status_audit a WHERE a.employee_id = v_guard AND a.id > v_hwm;
    IF v_n IS DISTINCT FROM 1 OR v_flip IS NOT TRUE THEN
      -- fail closed: the restore is rolled back with everything else (no unlinked flip is ever left behind)
      RAISE EXCEPTION 'gm_return_borrowed: the status history row of the return was not found' USING ERRCODE = '55000';
    END IF;
    UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor, return_status_audit_id = v_link
     WHERE m.id = p_movement_id AND m.returned_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';   -- rolls the employee write back too
    END IF;

    RETURN jsonb_build_object('status', 'returned', 'guard_id', v_guard, 'restored_detachment_id', v_dest)
           || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
  END IF;

  -- ---- f. the sole open loan, NOT restorable: stamp only; the guard is left exactly as they are -----------------------------
  UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor
   WHERE m.id = p_movement_id AND m.returned_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object('status', 'stamped', 'guard_id', v_guard);
END
$function$;

REVOKE ALL ON FUNCTION public.gm_return_borrowed(uuid, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_return_borrowed(uuid, boolean, text) TO service_role, authenticated;
COMMENT ON FUNCTION public.gm_return_borrowed(uuid, boolean, text) IS $cmt$Atomic manual Return now (#1778 3a, replaced in PR 4b B): actor gate (42501); locks the guard employees row, then the guard's open loans ORDER BY id, then the loan. Two or more open loans -> other_open_loan (+open_loans), nothing written. The sole open loan: restorable (prior_status not NULL / borrowed AND the guard is in the loan's state) -> asks gm_closed_store_conflict, writes status on_duty + store (NULL when p_unassign_if_store_closed was honored) and returned_at/returned_by together -> returned; otherwise stamps returned_at/returned_by only, the guard untouched -> stamped. Also already_returned / not_borrowed / conflict store_closed. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s. #1908 (20261125120000): a restoring return also stores the id of the borrowed -> on_duty status-history row it wrote (return_status_audit_id), read between a high-water mark taken under the guard lock and the stamp; not exactly one such row = 55000, nothing written. A stamp-only return leaves the link NULL.$cmt$;

CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today     date := (now() at time zone 'Asia/Manila')::date;
  v_count     int := 0;
  v_skipped   int := 0;
  v_errors    int := 0;
  v_first_state text;
  v_notice_on boolean;
  g           record;
  l           record;
  v_cur_status text;
  v_cur_det    uuid;
  v_open       int;
  v_ids        uuid[];
  v_due_ids    uuid[];
  v_pstatus    text;
  v_prior      uuid;
  v_to         uuid;
  v_conf       jsonb;
  v_reason     text;
  v_blk        int;
  v_rows       int;
  v_enabled    boolean;
  v_code       text;
  v_hwm        bigint;
  v_n          int;
  v_link       bigint;
  v_flip       boolean;
BEGIN
  FOR g IN
    SELECT DISTINCT guard_id
      FROM public.guard_movement_reports
     WHERE movement_type = 'on_duty_borrowed'
       AND review_status = 'borrowed'
       AND returned_at IS NULL
       AND expected_return IS NOT NULL
       AND expected_return < v_today
     ORDER BY guard_id
  LOOP
    v_blk := 0;
    v_link := NULL;   -- per guard: guard 1's link never reaches guard 2 (#1908)
    BEGIN
      -- the guard first; a row held by another transaction (or gone) skips this guard as a whole
      SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      -- every open loan of the guard, counted under the guard lock, then locked in id order; a busy loan skips the guard
      SELECT count(*)::int INTO v_open
        FROM public.guard_movement_reports x
       WHERE x.guard_id = g.guard_id AND x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.returned_at IS NULL;
      v_ids := ARRAY[]::uuid[];
      v_due_ids := ARRAY[]::uuid[];
      FOR l IN
        SELECT m.id, m.expected_return, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
          FROM public.guard_movement_reports m
         WHERE m.guard_id = g.guard_id AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
         ORDER BY m.id
           FOR NO KEY UPDATE SKIP LOCKED
      LOOP
        v_ids := v_ids || l.id;
        IF l.expected_return IS NOT NULL AND l.expected_return < v_today THEN
          v_due_ids := v_due_ids || l.id;
        END IF;
        v_pstatus := l.prior_status;
        v_prior := l.prior_detachment_id;
        v_to := l.borrowed_to_detachment_id;
      END LOOP;
      IF cardinality(v_ids) < v_open THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;
      IF cardinality(v_due_ids) = 0 THEN
        CONTINUE;   -- nothing is due any more (returned or changed since the scan)
      END IF;

      -- the one return rule: restorable only for the sole open loan, with a provable home and the guard in the loan's state
      IF cardinality(v_ids) = 1
         AND v_pstatus IS NOT NULL AND v_pstatus <> 'borrowed'
         AND v_cur_status = 'borrowed'
         AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_to, v_prior) THEN
        v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_prior);
        IF v_conf IS NULL THEN
          -- #1908: the exact link to the status-history row THIS update writes. The guard row is locked above (FOR NO KEY UPDATE), so no other
          -- transaction can add an audit row of this guard: the high-water mark read now bounds exactly the row the UPDATE below writes.
          -- expired-licence duty block: the nightly return is a reversal checked against the provenance ledger (no actor, so no override). Its
          -- own sub-block: a refusal (EWL01) takes the existing not_moved outcome (loan closed, guard left where they are), never a systematic error.
          BEGIN
          PERFORM public.licence_grant_reversal_core(v_ids[1], NULL, g.guard_id, 'on_duty', v_prior, 'cron_return_due_borrowed', NULL);
          SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id;
          UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior WHERE e.id = g.guard_id;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows = 0 THEN
            RAISE EXCEPTION 'cron_return_due_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
          END IF;
          SELECT count(*)::int, min(a.id), bool_and(a.old_status IS NOT DISTINCT FROM 'borrowed' AND a.new_status IS NOT DISTINCT FROM 'on_duty')
            INTO v_n, v_link, v_flip
            FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id AND a.id > v_hwm;
          IF v_n IS DISTINCT FROM 1 OR v_flip IS NOT TRUE THEN
            -- counted as this guard's error by the block below: its restore and stamp roll back, the loan stays due for tomorrow
            RAISE EXCEPTION 'cron_return_due_borrowed: the status history row of the return was not found' USING ERRCODE = '55000';
          END IF;
          v_reason := NULL;            -- restored: no notice
          EXCEPTION WHEN SQLSTATE 'EWL01' THEN
            v_reason := 'not_moved';   -- the licence block refused the restore: loan closed, guard left where they are
          END;
        ELSE
          v_reason := 'not_moved';     -- the home store has closed: loan closed, guard left where they are
        END IF;
      ELSIF cardinality(v_ids) >= 2 THEN
        v_reason := 'several_loans';
      ELSE
        v_reason := 'not_moved';
      END IF;

      UPDATE public.guard_movement_reports m SET returned_at = now(), return_status_audit_id = v_link WHERE m.id = ANY (v_due_ids) AND m.returned_at IS NULL;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> cardinality(v_due_ids) THEN
        RAISE EXCEPTION 'cron_return_due_borrowed: a loan was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_blk := v_rows;

      IF v_reason IS NOT NULL THEN
        SELECT r.enabled INTO v_enabled FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_check';
        IF v_enabled IS TRUE THEN
          SELECT e.guard_code INTO v_code FROM public.employees e WHERE e.id = g.guard_id;
          INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
          VALUES ('deployment.loan_return_check', 'medium',
                  CASE v_reason WHEN 'several_loans' THEN 'Borrowed guard has several loans: check placement'
                                ELSE 'Borrowed guard was not moved back: check placement' END,
                  CASE v_reason WHEN 'several_loans' THEN 'A guard with more than one open loan had a due loan closed overnight. The guard was not moved. Open Borrowed Guards (Returned) and check where the guard is posted.'
                                ELSE 'A due loan was closed overnight but the guard was left where they are. Open Borrowed Guards (Returned) and check where the guard is posted.' END,
                  'employees', g.guard_id, 'unread',
                  jsonb_build_object('guard_id', g.guard_id, 'guard_code', v_code, 'reason', v_reason, 'loans_closed', v_blk));
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- this guard only: its stamp, restore, audit row and notice are rolled back together; the loans stay due for tomorrow
      v_blk := 0;
      RAISE WARNING 'cron_return_due_borrowed: a guard was skipped after an error (guard id %)', g.guard_id;
      -- count it, and keep the SQLSTATE of the FIRST failure only (a 5-character code, never the message: h14)
      IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF;
      v_errors := v_errors + 1;
    END;
    v_count := v_count + v_blk;
  END LOOP;

  IF v_skipped > 0 THEN
    RAISE LOG 'cron_return_due_borrowed: % guard(s) skipped because a row was locked', v_skipped;
  END IF;

  -- #2063: BEFORE the upsert below overwrites it, keep the CURRENT cron_run_results row of this job in cron_run_result_history (ON CONFLICT DO NOTHING). A
  -- failing result written by a call that ran the previous body (which writes no history) would otherwise be erased by this call. Its own sub-block, never raises.
  -- LOCK TABLE first: under READ COMMITTED a plain read (and a row lock) cannot see the row of a previous-body call that has upserted but not committed, and when no
  -- committed row exists a row lock locks nothing at all; the upsert below would then wait for that commit and overwrite the row unseen. SHARE ROW EXCLUSIVE conflicts
  -- with the ROW EXCLUSIVE of any INSERT or UPDATE of cron_run_results, so this statement WAITS for every in-flight writer's commit (and a second new-body call waits
  -- for this one); the read after it takes a fresh snapshot, sees the COMMITTED row, and the lock (held to commit; a lock taken in a sub-block survives its
  -- successful end) keeps every writer out until the upsert below is done. Only cron_return_due_borrowed writes the table, and it takes this lock after its guard and
  -- loan rows (SKIP LOCKED, never waited on): nothing it holds is waited on by a writer of cron_run_results, so there is no lock cycle.
  BEGIN
    LOCK TABLE public.cron_run_results IN SHARE ROW EXCLUSIVE MODE;
    INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    SELECT r.job_name, r.run_started_at, r.run_finished_at, r.returned, r.skipped, r.errors, r.first_sqlstate, r.updated_at
      FROM public.cron_run_results r WHERE r.job_name = 'borrowed-auto-return'
    ON CONFLICT (job_name, run_started_at) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cron_return_due_borrowed: the previous run result could not be kept in the history';
  END;

  -- The run's own result (#1998), written ALWAYS (errors or not) where Cron Health reads it, in its own sub-block that never raises: the notice
  -- below goes through admin_notifications, so a cause that breaks BOTH the returns and the notices must still leave a trace that does not.
  -- run_started_at = now() is the start of this pg_cron transaction (the run's own window), run_finished_at the clock now.
  BEGIN
    INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now())
    ON CONFLICT (job_name) DO UPDATE
      SET run_started_at = EXCLUDED.run_started_at, run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
          skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cron_return_due_borrowed: the run result could not be written';
  END;

  -- #2063: the same run, kept PER RUN in cron_run_result_history (cron_run_results above is the latest-call row, written first and unchanged, so a
  -- call that started on the previous body still leaves it). A manual call has its own run_started_at and never replaces the scheduled run's row.
  -- Its own sub-block: a failure here never loses the cron_run_results row above, and the other way round. Constant WARNING text only.
  BEGIN
    INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now())
    ON CONFLICT (job_name, run_started_at) DO UPDATE
      SET run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
          skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
    -- retention: this job's rows older than 35 days, in a nested sub-block so a failed trim never loses the row just written
    BEGIN
      DELETE FROM public.cron_run_result_history WHERE job_name = 'borrowed-auto-return' AND run_started_at < now() - interval '35 days';
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cron_return_due_borrowed: old run history could not be trimmed';
    END;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cron_return_due_borrowed: the run history could not be written';
  END;

  -- Visibility of a systematic failure (#1923): per-guard isolation (O25) keeps the successful returns, so a cause that hits every guard
  -- of one kind would otherwise leave the job green with a lower count. Logged once, constant text, then ONE admin notice. The notice has
  -- its own sub-block: if it cannot be written that is a WARNING only. Never raise an error here: it would roll back the returns above.
  IF v_errors > 0 THEN
    RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;
    BEGIN
      SELECT r.enabled INTO v_notice_on FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_errors';
      IF v_notice_on IS TRUE THEN
        INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
        VALUES ('deployment.loan_return_errors', 'high',
                'The nightly borrowed-guard return had errors',
                'The nightly job that sends borrowed guards back could not process some guards and left their loans open for tomorrow. If this repeats, ask engineering to check the database log for the job borrowed-auto-return.',
                'cron', NULL, 'unread',
                jsonb_build_object('errors', v_errors, 'returned', v_count, 'skipped', v_skipped, 'first_sqlstate', v_first_state));
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cron_return_due_borrowed: the error notice could not be written';
    END;
  END IF;

  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;
COMMENT ON FUNCTION public.cron_return_due_borrowed() IS $cmt$Nightly auto-return (PR 4b C): per guard, ORDER BY guard_id, in its own exception block; employee then open loans FOR NO KEY UPDATE SKIP LOCKED (a busy guard is skipped). The guard's ONLY open loan, restorable (prior_status not NULL / borrowed, guard in the loan's state) and not onto a closed store -> guard back on duty at the prior store, no notice. Otherwise the DUE loans are stamped only, the guard untouched, and one admin_notifications row (deployment.loan_return_check: several_loans / not_moved) per guard. Returns the number of loans stamped. A guard whose block fails is skipped (WARNING); the failures are counted, logged once, and one admin_notifications row (deployment.loan_return_errors) is written in its own sub-block (#1923). #1908 (20261125120000): the restored branch also stores the id of the status-history row it wrote (return_status_audit_id; none or several = 55000, that guard rolls back as an error); stamp-only branches leave it NULL. #1998: every run, errors or not, upserts its result (returned, skipped, errors, first SQLSTATE, start and finish) into cron_run_results in a sub-block that never raises. #2063 (20261201120000): every run also upserts its row into cron_run_result_history (one row per run, this job's rows older than 35 days trimmed) in a separate sub-block that never raises; cron_run_results stays the latest-call row. A manual call never replaces the scheduled run's history row.$cmt$;

CREATE OR REPLACE FUNCTION public.apply_awol_unverified(p_guard_id uuid, p_source_movement_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_system_actor uuid := '00000000-0000-0000-0000-0000000005a5';
  v_status text;
  v_det    uuid;
  v_src    record;
  v_new_id uuid;
  v_conf   jsonb;
BEGIN
  -- Fresh snapshot under the row lock (TOCTOU guard).
  SELECT status, detachment_id INTO v_status, v_det
    FROM employees WHERE id = p_guard_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Never newly place a guard on a closed store: this only ever bites a LEGACY permanent-out row sitting on one (an active guard keeps its
  -- store, so it is not a new placement and is still flagged). A refusal raises and writes nothing.
  v_conf := public.gm_closed_store_conflict(v_status, v_det, 'awol_unverified', v_det);
  IF v_conf IS NOT NULL THEN
    RAISE EXCEPTION 'apply_awol_unverified: the store has closed' USING ERRCODE = 'P0001', DETAIL = v_conf::text;
  END IF;

  SELECT movement_type, effective_date, expected_return, detachment_id
    INTO v_src FROM guard_movement_reports WHERE id = p_source_movement_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Idempotency + safety: only flip if STILL on that exact leave.
  IF v_status IS DISTINCT FROM v_src.movement_type THEN RETURN NULL; END IF;

  INSERT INTO guard_movement_reports (
    guard_id, movement_type, review_status, applied_to_status,
    effective_date, expected_return, submitted_by, reviewer_id, reviewed_at,
    detachment_id, prior_status, prior_detachment_id, notes
  ) VALUES (
    p_guard_id, 'awol_unverified', 'acknowledged', true,
    v_src.effective_date, v_src.expected_return, v_system_actor, v_system_actor, now(),
    COALESCE(v_src.detachment_id, v_det), v_status, v_det,
    'Auto: ' || v_src.movement_type || ' lapsed ' || v_src.effective_date || '→' ||
      COALESCE(v_src.expected_return::text, '?') || ', no return filed'
  ) RETURNING id INTO v_new_id;

  PERFORM public.licence_note_applied_op_core(v_new_id, NULL, p_guard_id);   -- provenance ledger: revert_awol_unverified is a reversal of this
  UPDATE employees SET status = 'awol_unverified' WHERE id = p_guard_id;
  RETURN v_new_id;
END $function$;

REVOKE ALL ON FUNCTION public.apply_awol_unverified(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_awol_unverified(uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.revert_awol_unverified(p_movement_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_mv         record;
  v_conf       jsonb;
BEGIN
  -- employee FIRST (3b-1: this was movement-first), then the movement and the re-check under both locks
  SELECT guard_id INTO v_guard FROM guard_movement_reports WHERE id = p_movement_id;
  IF NOT FOUND THEN RETURN false; END IF;

  SELECT status, detachment_id INTO v_cur_status, v_cur_det
    FROM employees WHERE id = v_guard FOR UPDATE;

  SELECT guard_id, movement_type, prior_status, prior_detachment_id
    INTO v_mv FROM guard_movement_reports WHERE id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_mv.guard_id IS DISTINCT FROM v_guard THEN RETURN false; END IF;
  IF v_mv.movement_type <> 'awol_unverified' THEN RETURN false; END IF;
  IF v_mv.prior_status IS NULL THEN RETURN false; END IF;

  v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, v_mv.prior_status, COALESCE(v_mv.prior_detachment_id, v_cur_det));
  IF v_conf IS NOT NULL THEN
    RAISE EXCEPTION 'revert_awol_unverified: the old store has closed' USING ERRCODE = 'P0001', DETAIL = v_conf::text;
  END IF;

  PERFORM public.licence_grant_reversal_core(p_movement_id, NULL, v_mv.guard_id, v_mv.prior_status, COALESCE(v_mv.prior_detachment_id, v_cur_det), 'revert_awol_unverified', NULL);
  UPDATE employees
     SET status = v_mv.prior_status,
         detachment_id = COALESCE(v_mv.prior_detachment_id, detachment_id)
   WHERE id = v_mv.guard_id;

  DELETE FROM guard_movement_reports WHERE id = p_movement_id;
  RETURN true;
END $function$;

REVOKE ALL ON FUNCTION public.revert_awol_unverified(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.revert_awol_unverified(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_to    text;
  v_key   text;
  v_set   text;
  v_rows  integer;
  v_reply jsonb;
  v_mid   uuid;
  v_kept  boolean := false;
  v_lres  text;
  v_lstate text;
  v_ldate date;
BEGIN
  IF p_request_id IS NULL OR p_from_status IS NULL OR p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: request, from status and guard are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k
   WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;

  BEGIN
    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only; the issuer derives the FINAL tuple exactly as the
    -- inner function does (the inner function is unchanged and gets no grant). Refused: nothing written, the request keeps its status.
    v_lres := public.licence_grant_reversal_request(p_request_id, p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed, p_licence_override_reason, 'gm_revert_request_restoring_guard');
    IF v_lres = 'refused' THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(p_guard_id, public.licence_posting_today()) s;
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());
    END IF;
    v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed);
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing); a bare NOT IN would be NULL and fall through (R2-F4)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN
      RETURN v_reply;   -- refused (store_closed): nothing was written, the request keeps its status
    END IF;

    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3', v_set)
      USING p_update, p_request_id, p_from_status;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';
    END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, (p_audit->>'actor_id')::uuid, p_audit->>'actor_role',
            CASE WHEN v_lres = 'override' THEN concat_ws(' ', p_audit->>'reason', 'Licence override: ' || btrim(p_licence_override_reason)) ELSE p_audit->>'reason' END);

    -- X1: the guard really was restored, so the movement the request had materialized goes too, and the request forgets it, in this same
    -- transaction. A guard_out reply keeps both (the movement is the record of what happened to a guard who is no longer active). Under the caller's
    -- RLS; a failing delete raises out of the call and rolls the restore and the request change back with it.
    IF v_reply->>'status' = 'restored' THEN
      SELECT r.materialized_movement_id INTO v_mid FROM public.guard_requests r WHERE r.id = p_request_id;
      IF v_mid IS NOT NULL THEN
        -- R1-F1: only a foreign_key_violation (an AWOL case or an arrival escalation still points at the movement) is absorbed, and only for this
        -- delete (the sub-block's implicit savepoint): the movement is kept, the revert commits, the reply says so. Anything else still rolls back all.
        v_rows := 0;
        BEGIN
          DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXCEPTION WHEN foreign_key_violation THEN
          v_kept := true;
        END;
        IF NOT v_kept OR v_to = 'pending' THEN
          UPDATE public.guard_requests r SET materialized_movement_id = NULL WHERE r.id = p_request_id AND r.materialized_movement_id IS NOT NULL;
        END IF;
        IF v_kept THEN
          v_reply := v_reply || jsonb_build_object('movement_kept', v_mid);
        ELSIF v_rows > 0 THEN
          v_reply := v_reply || jsonb_build_object('movement_deleted', v_mid);
        END IF;
      END IF;
    END IF;

    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END
$function$;

REVOKE ALL ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text) TO service_role, authenticated;
COMMENT ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text) IS $cmt$Guard Request cancel / undo-approval (#1778, R1-B1, X1): in ONE transaction restores the guard (gm_restore_guard_after_request_revert: guard row lock, closed-store check), applies the request's guarded status UPDATE (id + expected status, allowlisted columns) plus its guard_request_audit row, and, when the guard was restored, deletes the request's materialized movement and clears the link (reply gains movement_deleted; when an AWOL case or arrival escalation still references the movement the delete alone is rolled back, the movement is kept and the reply gains movement_kept instead). A closed-store refusal returns the restore reply with nothing written; a request no longer in p_from_status returns conflict request_state with the restore rolled back; reply guard_out (guard permanently out) still commits the request change and keeps the movement. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s.$cmt$;

CREATE OR REPLACE FUNCTION public.guard_request_transition(p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb, p_expected jsonb DEFAULT '{}'::jsonb, p_coguards uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_uid     uuid := auth.uid();
  v_to      text;
  v_upd     jsonb;
  v_exp     jsonb;
  v_key     text;
  v_allowed text[] := ARRAY['status'];
  v_revise  boolean;
  v_snap    boolean;
  v_lreason text;
  v_lgiven  boolean := false;
  v_set     text;
  v_rows    integer;
  r         public.guard_requests%ROWTYPE;
BEGIN
  -- 1. arguments
  IF p_request_id IS NULL OR p_from_status IS NULL THEN
    RAISE EXCEPTION 'guard_request_transition: request and from status are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object'
     OR (p_expected IS NOT NULL AND jsonb_typeof(p_expected) <> 'object') THEN
    RAISE EXCEPTION 'guard_request_transition: update, audit and expected must be JSON objects' USING ERRCODE = '22023';
  END IF;
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'guard_request_transition: not signed in' USING ERRCODE = '42501';
  END IF;
  v_exp := COALESCE(p_expected, '{}'::jsonb);
  v_upd := p_update;
  v_to  := COALESCE(p_update->>'status', p_from_status);

  -- edge allowlist: the TS ALLOWED table plus pending -> pending (the filer's edit in place)
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'approved'), ('pending', 'flagged'), ('pending', 'cancelled'), ('flagged', 'pending'),
                                            ('flagged', 'cancelled'), ('approved', 'pending'), ('approved', 'cancelled'), ('pending', 'pending')), false) THEN
    RAISE EXCEPTION 'guard_request_transition: % -> % is not a transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  v_revise := p_update ?| ARRAY['start_date', 'end_date', 'reason'];

  -- 2. key allowlist per edge
  IF v_to = 'approved' THEN v_allowed := v_allowed || ARRAY['approved_at', 'approved_by', 'admin_assigned_detachment_id', 'licence_override_reason']; END IF;
  IF v_to = 'flagged'  THEN v_allowed := v_allowed || ARRAY['flagged_at', 'flagged_by', 'admin_note']; END IF;
  IF v_to = 'cancelled' THEN v_allowed := v_allowed || ARRAY['cancelled_at', 'cancelled_by', 'cancelled_actor_role']; END IF;
  IF p_from_status = 'approved' AND v_to = 'pending' THEN
    v_allowed := v_allowed || ARRAY['approved_at', 'approved_by'];
    IF COALESCE(jsonb_typeof(p_update->'approved_at'), 'null') <> 'null' OR COALESCE(jsonb_typeof(p_update->'approved_by'), 'null') <> 'null' THEN
      RAISE EXCEPTION 'guard_request_transition: an undo-approval clears the approval fields' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_from_status = 'flagged' AND v_to = 'pending' THEN
    v_allowed := v_allowed || ARRAY['flagged_at', 'flagged_by', 'start_date', 'end_date', 'reason'];
    IF COALESCE(jsonb_typeof(p_update->'flagged_at'), 'null') <> 'null' OR COALESCE(jsonb_typeof(p_update->'flagged_by'), 'null') <> 'null' THEN
      RAISE EXCEPTION 'guard_request_transition: an un-flag clears the flag fields' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_from_status = 'pending' AND v_to = 'pending' THEN
    v_allowed := v_allowed || ARRAY['start_date', 'end_date', 'reason'];
    IF NOT v_revise THEN
      RAISE EXCEPTION 'guard_request_transition: an edit in place must carry start_date, end_date or reason' USING ERRCODE = '22023';
    END IF;
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k WHERE k <> ALL (v_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'guard_request_transition: column "%" is not updatable on % -> %', v_key, p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  -- server-owned values: every present, non-null *_at is now() and *_by is the caller (F5), whatever the caller sent
  FOREACH v_key IN ARRAY ARRAY['approved_at', 'flagged_at', 'cancelled_at'] LOOP
    IF COALESCE(jsonb_typeof(v_upd->v_key), 'null') <> 'null' THEN v_upd := jsonb_set(v_upd, ARRAY[v_key], to_jsonb(now())); END IF;
  END LOOP;
  FOREACH v_key IN ARRAY ARRAY['approved_by', 'flagged_by', 'cancelled_by'] LOOP
    IF COALESCE(jsonb_typeof(v_upd->v_key), 'null') <> 'null' THEN v_upd := jsonb_set(v_upd, ARRAY[v_key], to_jsonb(v_uid)); END IF;
  END LOOP;

  -- the licence override reason is a pseudo-key of the approve edge only: it is never a column, so it leaves the update before the SET is built and is
  -- recorded atomically with the approval by licence_request_override_set below (the caller's own entitlement is checked there, 42501 rolls all back)
  v_lgiven := COALESCE(jsonb_typeof(v_upd->'licence_override_reason'), 'null') <> 'null';
  v_lreason := v_upd->>'licence_override_reason';
  v_upd := v_upd - 'licence_override_reason';

  -- 3. expected snapshot: required on the approve edge and whenever the update carries dates / reason (a revise); a status-only un-flag needs none
  SELECT k INTO v_key FROM jsonb_object_keys(v_exp) AS k WHERE k <> ALL (ARRAY['start_date', 'end_date', 'reason', 'materialized_movement_id']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'guard_request_transition: expected key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;
  v_snap := v_to = 'approved' OR v_revise;
  IF v_snap AND NOT (v_exp ?& ARRAY['start_date', 'end_date', 'reason']) THEN
    RAISE EXCEPTION 'guard_request_transition: this transition needs the expected start_date, end_date and reason' USING ERRCODE = '22023';
  END IF;

  -- 4. lock the request (RLS: a caller who can neither see nor update it gets not_found)
  SELECT * INTO r FROM public.guard_requests g WHERE g.id = p_request_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'not_found');
  END IF;

  -- 5. under the lock: state, then the caller's snapshot, then D1 / F2
  IF r.status <> p_from_status THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');
  END IF;
  IF (v_exp ? 'start_date' AND (v_exp->>'start_date')::date IS DISTINCT FROM r.start_date)
     OR (v_exp ? 'end_date' AND (v_exp->>'end_date')::date IS DISTINCT FROM r.end_date)
     OR (v_exp ? 'reason' AND NULLIF(v_exp->>'reason', '') IS DISTINCT FROM NULLIF(r.reason, ''))
     OR (v_exp ? 'materialized_movement_id' AND (v_exp->>'materialized_movement_id')::uuid IS DISTINCT FROM r.materialized_movement_id) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_changed');
  END IF;
  IF r.materialized_movement_id IS NOT NULL
     AND ((v_to = 'cancelled' AND current_user = 'authenticated' AND NOT (SELECT public.is_admin_tier()))
          OR (p_from_status = 'approved' AND v_to IN ('cancelled', 'pending'))) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'already_moved');
  END IF;

  -- 6. the guarded UPDATE (same dynamic-SET shape as gm_revert_request_restoring_guard). The co-guard votes are NOT written here: the seed trigger on
  --    guard_requests re-seeds them inside this statement when the dates / store / subject changed (20261216100000), so a refused audit row below rolls it back too.
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(v_upd) AS k;
  EXECUTE format('UPDATE public.guard_requests g SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE g.id = $2', v_set)
    USING v_upd, p_request_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'guard_request_transition: not allowed' USING ERRCODE = '42501';
  END IF;

  IF v_lgiven THEN
    PERFORM public.licence_request_override_set(p_request_id, v_lreason);
  END IF;

  -- 7. the audit row, from / to taken from the validated transition (never from p_audit), judged by the audit policy
  INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (p_request_id, p_from_status, v_to, v_uid, p_audit->>'actor_role', p_audit->>'reason');

  RETURN jsonb_build_object('status', 'ok');
END
$function$;

REVOKE ALL ON FUNCTION public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[]) TO service_role, authenticated;
COMMENT ON FUNCTION public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[]) IS $cmt$Guard Request status write (#2218): in ONE transaction locks the request FOR NO KEY UPDATE, refuses a changed state (conflict request_state), a changed approve / revise snapshot (request_changed) or a moved guard (already_moved: any non-admin cancel, every edge leaving approved), applies an allowlisted UPDATE (*_at = now(), *_by = the caller) and writes the audit row. p_coguards is accepted and IGNORED since 20261216100000: the co-guard votes are seeded and re-seeded by the SQL trigger guard_requests_seed_coguard_votes. SECURITY INVOKER: RLS, the filer write guard and the audit policy stay the authority. lock_timeout 5s.$cmt$;

CREATE OR REPLACE FUNCTION public.materialize_one_request(p_request_id uuid, p_actor_role text DEFAULT 'cron'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  r RECORD;
  v_today           date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_movement_id     uuid;
  v_movement_type   text;
  v_employee_status text;
  v_submitted_by    uuid;
  v_audit_reason    text;
  v_guard_status    text;
  v_guard_det       uuid;
  v_conf            jsonb;
  v_current         RECORD;
  v_lstate          text;
  v_lexp            date;
  v_lgen            uuid;
  v_lov             public.guard_request_licence_overrides%ROWTYPE;
  v_lover           boolean := false;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_active_user() THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;

  -- 3b-1: the admin gate is the tier (was the literal roles @> ARRAY['admin'], AGENTS.md 'Admin tier and RLS'): every admin keeps access
  IF auth.uid() IS NOT NULL AND NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'Forbidden: admin role required to call materialize_one_request';
  END IF;

  SELECT id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id,
         start_date, end_date, reason, status, approved_by, filing_supervisor_id,
         materialized_movement_id
  INTO   r
  FROM   public.guard_requests
  WHERE  id = p_request_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Request not found: %', p_request_id;
  END IF;

  IF r.materialized_movement_id IS NOT NULL THEN
    RETURN r.materialized_movement_id;
  END IF;

  IF r.status <> 'approved' THEN
    RAISE EXCEPTION 'Cannot materialize a % request', r.status;
  END IF;

  -- The guard row is locked FIRST (3b-1: before this only the final UPDATE locked it), so the closed-store question below is asked
  -- with the guard's status and store held still; the store is locked after it (guard -> store, the order of every writer).
  SELECT status, detachment_id, license_expiry_date, license_generation INTO v_guard_status, v_guard_det, v_lexp, v_lgen
  FROM   public.employees
  WHERE  id = r.subject_guard_id
  FOR UPDATE;

  -- #2131: the plain read above ran BEFORE the wait for the guard lock, so a cancel / un-approve / second materialize may have committed
  -- while we waited. Re-read the request WITH its row lock (lock order guard -> request, as gm_revert_request_restoring_guard) into the
  -- record the rest of the body builds the movement from, and refuse a request that is no longer approved or already materialized.
  -- Nothing has been written yet, so the raise leaves everything untouched.
  SELECT id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id,
         start_date, end_date, reason, status, approved_by, filing_supervisor_id,
         materialized_movement_id
  INTO   v_current
  FROM   public.guard_requests
  WHERE  id = p_request_id
  FOR NO KEY UPDATE;

  -- A request re-pointed at ANOTHER guard while we waited would make us write to a guard we never locked (the lock, the EWT01 check and the
  -- closed-store check above were taken for the guard of the first read), so that is refused too. No app path edits subject_guard_id; this
  -- is defence in depth against a direct admin / service-role UPDATE.
  IF NOT FOUND OR v_current.status IS DISTINCT FROM 'approved' OR v_current.materialized_movement_id IS NOT NULL
     OR v_current.subject_guard_id IS DISTINCT FROM r.subject_guard_id THEN
    RAISE EXCEPTION
      'Cannot materialize request %: it changed while waiting (status %, materialized %)',
      p_request_id, COALESCE(v_current.status, 'missing'), (v_current.materialized_movement_id IS NOT NULL)
      USING ERRCODE = 'EWT03';
  END IF;
  r := v_current;

  IF public.is_permanent_out_status(v_guard_status) THEN
    RAISE EXCEPTION
      'Cannot materialize a % request: the guard''s record is % (permanently out). A returning guard must be re-enrolled as a new guard with a new guard code first.',
      r.request_type, v_guard_status
      USING ERRCODE = 'EWT01';
  END IF;

  -- A transfer onto a store that has closed is a mistake the request must be re-pointed for: no unassign flag, nothing written.
  IF r.request_type = 'transfer' THEN
    -- the helper's FOR SHARE on the target store is bounded by its own 5 s lock_timeout: a store termination (or any transaction that
    -- touched that row) still open after that surfaces as EWT04 "busy, retry", with nothing written. EWT02 is raised OUTSIDE this
    -- sub-block and propagates unchanged.
    BEGIN
      v_conf := public.gm_closed_store_conflict(v_guard_status, v_guard_det, 'on_duty', r.admin_assigned_detachment_id);
    EXCEPTION
      WHEN lock_not_available THEN
        RAISE EXCEPTION
          'Cannot materialize request %: the target store % is busy (its record is locked by another change); nothing was written, try again shortly',
          p_request_id, r.admin_assigned_detachment_id
          USING ERRCODE = 'EWT04';
    END;
    IF v_conf IS NOT NULL THEN
      RAISE EXCEPTION
        'Cannot materialize a transfer request: the target store % closed on %. Cancel this request and file a new transfer to an open store.',
        v_conf->>'detachment_name', COALESCE(v_conf->>'end_date', 'a date that was not recorded')
        USING ERRCODE = 'EWT02', DETAIL = v_conf::text;
    END IF;
  END IF;

  -- expired-licence duty block: only a transfer POSTS the guard (the other request types move them off duty). A blocked person materializes only
  -- with the override recorded atomically at approval, for THIS employee and THIS store (checked before the NULL-safe licence compare), not yet used and
  -- for the licence as it still stands. Enforce raises EWL01 with nothing written (the request stays approved); report labels and proceeds.
  IF r.request_type = 'transfer' AND public.licence_is_posting(v_guard_status, v_guard_det, 'on_duty', r.admin_assigned_detachment_id, false) THEN
    SELECT s.state INTO v_lstate FROM public.licence_posting_state(r.subject_guard_id, v_today) s;
    IF v_lstate IN ('expired', 'missing') THEN
      SELECT o.* INTO v_lov FROM public.guard_request_licence_overrides o
       WHERE o.request_id = r.id AND o.employee_id = r.subject_guard_id AND o.target_detachment_id = r.admin_assigned_detachment_id
         AND r.status = 'approved' AND o.used_at IS NULL
         AND o.licence_expiry_date IS NOT DISTINCT FROM v_lexp AND o.license_generation IS NOT DISTINCT FROM v_lgen;
      IF FOUND THEN
        PERFORM public.licence_grant_internal('override', r.subject_guard_id, 'on_duty', r.admin_assigned_detachment_id, 'materialize_one_request', v_lov.reason, v_lov.actor_id);
        v_lover := true;
      ELSIF public.licence_posting_mode() = 'enforce' THEN
        RAISE EXCEPTION '%', CASE WHEN v_lstate = 'missing' THEN 'No licence expiry date on file'
                                  ELSE 'Licence expired on ' || to_char(v_lexp, 'FMDD Mon YYYY') END
          USING ERRCODE = 'EWL01';
      ELSE
        PERFORM public.licence_grant_override(r.subject_guard_id, 'on_duty', r.admin_assigned_detachment_id, NULL, 'materialize_one_request');
      END IF;
    ELSIF public.licence_posting_mode() = 'report' THEN
      PERFORM public.licence_grant_override(r.subject_guard_id, 'on_duty', r.admin_assigned_detachment_id, NULL, 'materialize_one_request');
    END IF;
  END IF;

  v_movement_type := CASE r.request_type
    WHEN 'vacation_leave'       THEN 'on_vacation_leave'
    WHEN 'swap_day_off'         THEN 'swap_day_off'
    WHEN 'consecutive_day_off'  THEN 'consecutive_day_off'
    WHEN 'transfer'             THEN 'assignment_order'
  END;

  v_employee_status := CASE r.request_type
    WHEN 'transfer' THEN 'on_duty'
    ELSE v_movement_type
  END;

  v_submitted_by := COALESCE(r.approved_by, r.filing_supervisor_id);

  INSERT INTO public.guard_movement_reports
    (submitted_by, guard_id, detachment_id, movement_type, effective_date,
     expected_return, notes, review_status, applied_to_status)
  VALUES (
    v_submitted_by,
    r.subject_guard_id,
    CASE WHEN r.request_type = 'transfer' THEN r.admin_assigned_detachment_id ELSE r.detachment_id END,
    v_movement_type,
    r.start_date,
    r.end_date,
    r.reason,
    'acknowledged',
    TRUE
  )
  RETURNING id INTO v_movement_id;

  IF v_lover THEN
    UPDATE public.guard_movement_reports SET licence_override_reason = v_lov.reason, licence_override_by = v_lov.actor_id, licence_override_at = v_lov.at WHERE id = v_movement_id;   -- display only (D7)
  END IF;
  PERFORM public.licence_note_applied_op_core(v_movement_id, r.id, r.subject_guard_id);   -- provenance ledger: the row a later cancel or auto-return is checked against
  IF r.request_type = 'transfer' THEN
    UPDATE public.employees
    SET    status = 'on_duty', detachment_id = r.admin_assigned_detachment_id
    WHERE  id = r.subject_guard_id;
  ELSE
    UPDATE public.employees
    SET    status = v_employee_status
    WHERE  id = r.subject_guard_id;
  END IF;

  UPDATE public.guard_requests
  SET    materialized_movement_id = v_movement_id
  WHERE  id = r.id;

  -- single use: a request override is consumed by the materialization of its request, whether or not it was needed this night (a renewal later rejected
  -- would otherwise leave a live authority behind), so a reset link or a deleted movement can never replay it
  IF r.request_type = 'transfer' THEN
    UPDATE public.guard_request_licence_overrides SET used_at = now(), used_movement_id = v_movement_id WHERE request_id = r.id AND used_at IS NULL;
  END IF;

  -- a deferral recorded by an earlier busy night has done its job (the cron's eligibility reads this table, nothing else). This DELETE must
  -- NEVER WAIT (R3-B1): the guard is already held here, and the nightly run holds deferral-row locks (its stale / expiry DELETE, its handler
  -- upsert) until it commits while it still needs guard rows later (the loop, the auto-return UPDATE), so a wait here would close a
  -- guard -> deferral / deferral -> guard cycle. Only a row that can be locked right now is deleted (the ctid list comes from a locking
  -- sub-select that skips rows another session holds); a row the cron holds stays, and the cron's own stale pass removes it on its next run
  -- (the request is materialized now, so that pass's materialized_movement_id IS NOT NULL arm matches it). Nothing reads a leftover row
  -- meanwhile: every eligibility test also requires materialized_movement_id IS NULL.
  DELETE FROM public.guard_request_materialize_deferrals
  WHERE  ctid = ANY (ARRAY(
           SELECT d.ctid
           FROM   public.guard_request_materialize_deferrals d
           WHERE  d.request_id = r.id
           FOR UPDATE SKIP LOCKED));

  v_audit_reason := CASE
    WHEN r.start_date = v_today
      THEN 'materialized on start_date'
    WHEN r.start_date <  v_today
      THEN format('materialized via catch-up (start_date was %s)', r.start_date)
    ELSE format('materialized on-demand (start_date is %s)', r.start_date)
  END;

  INSERT INTO public.guard_request_audit
    (request_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES
    (r.id, 'approved', 'approved', auth.uid(), p_actor_role, v_audit_reason);

  RETURN v_movement_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.materialize_one_request(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.materialize_one_request(uuid,text) TO service_role, authenticated;
COMMENT ON FUNCTION public.materialize_one_request(uuid,text) IS $cmt$Materialize one approved guard request: movement row + employees.status flip + linkage + audit. Does NOT notify — every caller (guard-requests-materialize cron route, materializeNow action) fires request_materialized via fanOutNotifications so the kind routes through the registry. A transfer whose target store has closed raises EWT02 (nothing written; DETAIL is the helper's JSON reply); a permanently-out guard raises EWT01. The request is re-read under its row lock after the guard lock: one that was cancelled, un-approved or materialized while this call waited raises EWT03 (nothing written). A target store row still locked after the helper's 5 s bound raises EWT04 (busy, retry; nothing written). On success the request's guard_request_materialize_deferrals row (set by an earlier busy night) is deleted without ever waiting for it: a row another session (the nightly run) holds is skipped and left to the cron's stale-deferral pass.$cmt$;

CREATE OR REPLACE FUNCTION public.cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false)
 RETURNS TABLE(out_event text, out_request_id uuid, out_guard_status text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_today          date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_yesterday      date := v_today - 1;
  v_two_days_ago   date := v_today - 2;
  v_catchup_start  date := v_today - 3;
  -- the oldest start_date a DEFERRED swap / consecutive day-off may still be applied for: the first day of its auto-return window below
  v_swap_floor     date := v_today - 4;
  v_consec_floor   date := v_today - 5;
  v_emit           boolean := COALESCE(p_emit_store_closed, false);
  v_rows           integer;
  v_code           text;
  r RECORD;
  tg RECORD;
BEGIN
  -- Deferral rows of requests that are no longer approved or already materialized (cancelled, un-approved, filed by another caller) are
  -- stale: drop them, so a request approved again later starts clean. Its own sub-block: a lock wait here must not abort the run.
  BEGIN
    DELETE FROM public.guard_request_materialize_deferrals df
    USING  public.guard_requests gr
    WHERE  gr.id = df.request_id
    AND    (gr.status <> 'approved' OR gr.materialized_movement_id IS NOT NULL);
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: stale deferral cleanup skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Expired deferrals (R2-B1): a deferred request older than the window whose period is over (see the migration header for the bounds) is
  -- NOT applied. ONE audit row (NOT EXISTS), the deferral row deleted, one constant RAISE LOG line, no out_event. Nothing was written to the
  -- guard, so no status is left that nothing returns.
  BEGIN
    WITH expired AS (
      DELETE FROM public.guard_request_materialize_deferrals df
      USING  public.guard_requests gr
      WHERE  gr.id = df.request_id
      AND    gr.status = 'approved'
      AND    gr.materialized_movement_id IS NULL
      AND    gr.start_date < v_catchup_start
      AND    NOT (CASE gr.request_type
                    WHEN 'transfer'            THEN true
                    WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                    WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                    WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                    ELSE false
                  END)
      RETURNING df.request_id AS rid
    ), crumbs AS (
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization expired: period over while deferred'
      FROM   expired x
      JOIN   public.guard_requests gr ON gr.id = x.rid
      WHERE  NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization expired:%'
      )
      RETURNING request_id
    )
    SELECT count(*) INTO v_rows FROM expired;
    IF v_rows > 0 THEN
      RAISE LOG 'cron_materialize_due_requests: deferred request(s) expired, period over (not applied)';
    END IF;
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE LOG 'cron_materialize_due_requests: expired-deferral pass skipped (SQLSTATE %)', SQLSTATE;
  END;

  -- Blocked materializations: audit breadcrumb once per request (the
  -- NOT EXISTS guard), and each NEWLY-breadcrumbed request comes back as a
  -- 'blocked' event exactly once — the caller notifies the filing supervisor.
  RETURN QUERY
  WITH blocked AS (
    INSERT INTO public.guard_request_audit
      (request_id, from_status, to_status, actor_id, actor_role, reason)
    SELECT gr.id, gr.status, gr.status, NULL, 'cron',
           format('materialization blocked: guard record is %s (permanently out)', e.status)
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM public.guard_request_materialize_deferrals df
      WHERE  df.request_id = gr.id
      AND    CASE gr.request_type
               WHEN 'transfer'            THEN true
               WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
               WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
               WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
               ELSE false
             END))
    AND    gr.materialized_movement_id IS NULL
    AND    public.is_permanent_out_status(e.status)
    AND    NOT EXISTS (
      SELECT 1 FROM public.guard_request_audit a
      WHERE  a.request_id = gr.id
      AND    a.reason LIKE 'materialization blocked:%'
    )
    RETURNING guard_request_audit.request_id AS rid
  )
  SELECT 'blocked'::text, b.rid, e.status
  FROM   blocked b
  JOIN   public.guard_requests gr ON gr.id = b.rid
  JOIN   public.employees e ON e.id = gr.subject_guard_id;

  -- Closed-target transfers (3b-1), only for the new route (p_emit_store_closed): one breadcrumb per request under the SAME NOT EXISTS guard as
  -- above, each newly-breadcrumbed request returned once as 'blocked_store_closed'. With the flag off nothing is written or returned (the
  -- loop below skips them), so an old route never sees an event it cannot name and a later run with the flag on still notifies.
  IF v_emit THEN
    RETURN QUERY
    WITH blocked AS (
      INSERT INTO public.guard_request_audit
        (request_id, from_status, to_status, actor_id, actor_role, reason)
      SELECT gr.id, gr.status, gr.status, NULL, 'cron',
             format('materialization blocked: target store closed (%s, %s)',
                    c.conf->>'detachment_name', COALESCE(c.conf->>'end_date', 'no end date'))
      FROM   public.guard_requests gr
      JOIN   public.employees e ON e.id = gr.subject_guard_id
      CROSS JOIN LATERAL (
        SELECT public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) AS conf
      ) c
      WHERE  gr.status = 'approved'
      AND    gr.request_type = 'transfer'
      AND    gr.start_date <= v_today
      AND    (gr.start_date >= v_catchup_start OR EXISTS (
        SELECT 1 FROM public.guard_request_materialize_deferrals df
        WHERE  df.request_id = gr.id
        AND    CASE gr.request_type
                 WHEN 'transfer'            THEN true
                 WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
                 WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
                 WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
                 ELSE false
               END))
      AND    gr.materialized_movement_id IS NULL
      AND    NOT public.is_permanent_out_status(e.status)
      AND    c.conf IS NOT NULL
      AND    NOT EXISTS (
        SELECT 1 FROM public.guard_request_audit a
        WHERE  a.request_id = gr.id
        AND    a.reason LIKE 'materialization blocked:%'
      )
      RETURNING guard_request_audit.request_id AS rid
    )
    SELECT 'blocked_store_closed'::text, b.rid, NULL::text
    FROM   blocked b;
  END IF;

  -- Materialize approved requests due in the catch-up window (oldest first).
  -- EWT01 (terminal guard) is swallowed — the normal case is already filtered
  -- out above. A transfer onto a closed store is skipped when the flag is off or
  -- it already carries a breadcrumb; otherwise (flag on) it goes through
  -- materialize_one_request, and EWT02 — a store that closed after discovery — is
  -- breadcrumbed and reported HERE, in the same run. EWT03 (the request changed while the call waited), EWT04 / lock_not_available (a store
  -- or guard row still locked after its bound) and deadlock_detected are kept per request too (#2132): the sub-block's writes are rolled
  -- back, the request stays approved and is retried by the next run, the loop carries on. Any other error aborts the run.
  -- A deferred request has a row in guard_request_materialize_deferrals (never the audit table, which any active user can write), which
  -- keeps it eligible here (and in the two blocked passes above) after start_date has left the 3-day window while its period is not over
  -- (vacation_leave: end_date >= today; swap day-off: start_date >= today - 4; consecutive day-off: start_date >= today - 5; transfer:
  -- always), until it materializes, is cancelled / un-approved, expires or is blocked (R1-B2, R2-B1).
  FOR r IN
    SELECT gr.id AS rid
    FROM   public.guard_requests gr
    JOIN   public.employees e ON e.id = gr.subject_guard_id
    WHERE  gr.status = 'approved'
    AND    gr.start_date <= v_today
    AND    (gr.start_date >= v_catchup_start OR EXISTS (
      SELECT 1 FROM public.guard_request_materialize_deferrals df
      WHERE  df.request_id = gr.id
      AND    CASE gr.request_type
               WHEN 'transfer'            THEN true
               WHEN 'vacation_leave'      THEN (gr.end_date IS NULL OR gr.end_date >= v_today)
               WHEN 'swap_day_off'        THEN gr.start_date >= v_swap_floor
               WHEN 'consecutive_day_off' THEN gr.start_date >= v_consec_floor
               ELSE false
             END))
    AND    gr.materialized_movement_id IS NULL
    AND    NOT public.is_permanent_out_status(e.status)
    AND    NOT (
      gr.request_type = 'transfer'
      AND public.gm_closed_store_conflict(e.status, e.detachment_id, 'on_duty', gr.admin_assigned_detachment_id, false) IS NOT NULL
      AND (
        NOT v_emit
        OR EXISTS (
          SELECT 1 FROM public.guard_request_audit a
          WHERE  a.request_id = gr.id
          AND    a.reason LIKE 'materialization blocked:%'
        )
      )
    )
    ORDER BY gr.start_date
  LOOP
    BEGIN
      PERFORM public.materialize_one_request(r.rid);
      out_event := 'materialized'; out_request_id := r.rid; out_guard_status := NULL;
      RETURN NEXT;
    EXCEPTION
      WHEN SQLSTATE 'EWT01' THEN
        NULL;
      WHEN SQLSTATE 'EWT02' THEN
        -- the sub-block's writes are already rolled back; the request stays approved
        IF v_emit THEN
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron',
                 format('materialization blocked: target store closed (%s, %s)', d.name, COALESCE(d.end_date::text, 'no end date'))
          FROM   public.guard_requests gr
          JOIN   public.detachments d ON d.id = gr.admin_assigned_detachment_id
          WHERE  gr.id = r.rid
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization blocked:%'
          );
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows > 0 THEN
            out_event := 'blocked_store_closed'; out_request_id := r.rid; out_guard_status := NULL;
            RETURN NEXT;
          END IF;
        END IF;
      WHEN SQLSTATE 'EWL01' THEN
        -- the expired-licence duty block refused the posting (enforce only); the sub-block's writes are rolled back, the request stays approved and is
        -- retried tomorrow. ONE audit row, once per request, and one event the route turns into a notice; the batch never aborts.
        INSERT INTO public.guard_request_audit
          (request_id, from_status, to_status, actor_id, actor_role, reason)
        SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization blocked: licence expired'
        FROM   public.guard_requests gr
        WHERE  gr.id = r.rid
        AND    NOT EXISTS (
          SELECT 1 FROM public.guard_request_audit a
          WHERE  a.request_id = gr.id
          AND    a.reason LIKE 'materialization blocked:%'
        );
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows > 0 THEN
          out_event := 'blocked_licence'; out_request_id := r.rid; out_guard_status := NULL;
          RETURN NEXT;
        END IF;
      WHEN SQLSTATE 'EWT03' OR SQLSTATE 'EWT04' OR lock_not_available OR deadlock_detected THEN
        -- the sub-block's writes are already rolled back; the request stays approved and unmaterialized, the next run retries it.
        -- One constant line: the request id and the SQLSTATE only. No out_event: the deployed route maps an unknown event to a fan-out failure.
        RAISE LOG 'cron_materialize_due_requests: request % left approved for the next run (SQLSTATE %)', r.rid, SQLSTATE;
        v_code := SQLSTATE;
        -- The DEFERRAL ROW (R1-B2 / R2 trust fix): it keeps a request deferred on its LAST window day eligible for the selections above
        -- after start_date has left the 3-day window. It lives in a table only this DEFINER function writes (guard_request_audit is
        -- writable by every active user and is never read for eligibility). One row per request, upserted; only while the request is still
        -- approved and unmaterialized. Its own sub-block so a lock wait here cannot abort the run either.
        BEGIN
          INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate)
          SELECT gr.id, v_code
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          ON CONFLICT (request_id) DO UPDATE
            SET last_deferred_at = now(),
                last_sqlstate    = EXCLUDED.last_sqlstate,
                defer_count      = public.guard_request_materialize_deferrals.defer_count + 1;
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % deferral row not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
        -- ONE human-readable audit row per request for its history (informational only: nothing selects on it). Constant text plus the
        -- SQLSTATE; written once (the NOT EXISTS). Own sub-block, same reason.
        BEGIN
          INSERT INTO public.guard_request_audit
            (request_id, from_status, to_status, actor_id, actor_role, reason)
          SELECT gr.id, gr.status, gr.status, NULL, 'cron',
                 format('materialization deferred: record busy or request changed (SQLSTATE %s)', v_code)
          FROM   public.guard_requests gr
          WHERE  gr.id = r.rid
          AND    gr.status = 'approved'
          AND    gr.materialized_movement_id IS NULL
          AND    NOT EXISTS (
            SELECT 1 FROM public.guard_request_audit a
            WHERE  a.request_id = gr.id
            AND    a.reason LIKE 'materialization deferred:%'
          );
        EXCEPTION
          WHEN lock_not_available OR deadlock_detected THEN
            RAISE LOG 'cron_materialize_due_requests: request % deferral breadcrumb not written (SQLSTATE %)', r.rid, SQLSTATE;
        END;
    END;
  END LOOP;

  -- Auto-return Swap-DO / Consec-DO whose return date has passed (widened
  -- catch-up windows; employees.status guard keeps this idempotent).
  CREATE TEMP TABLE IF NOT EXISTS tmp_returned_guards (
    subject_guard_id uuid,
    request_id       uuid,
    request_type     text
  ) ON COMMIT DROP;

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'swap_day_off'
  AND    gr.status = 'approved'
  AND    gr.start_date BETWEEN (v_today - 4) AND v_yesterday
  AND    e.status = 'swap_day_off';

  INSERT INTO tmp_returned_guards (subject_guard_id, request_id, request_type)
  SELECT gr.subject_guard_id, gr.id, gr.request_type
  FROM   public.guard_requests gr
  JOIN   public.employees e ON e.id = gr.subject_guard_id
  WHERE  gr.request_type = 'consecutive_day_off'
  AND    gr.status = 'approved'
  AND    gr.start_date BETWEEN (v_today - 5) AND v_two_days_ago
  AND    e.status = 'consecutive_day_off';

  -- One guard at a time, each in its own sub-block (the run is ONE transaction: an uncaught refusal, lock wait or deadlock would roll the whole run
  -- back). The return is a reversal checked against the provenance ledger (the core issues nothing when the write is not a posting). A guard the licence
  -- block refuses stays on leave this run, gets no auto_returned row, and is retried tomorrow inside the window; ONE audit row + event tells the notice
  -- route, so the person is not left unseen after the window closes.
  FOR tg IN SELECT x.subject_guard_id, x.request_id FROM tmp_returned_guards x ORDER BY x.request_id LOOP
    BEGIN
      PERFORM public.licence_grant_reversal_core(NULL, tg.request_id, tg.subject_guard_id, 'on_duty',
                (SELECT e0.detachment_id FROM public.employees e0 WHERE e0.id = tg.subject_guard_id), 'cron_auto_return', NULL);
      UPDATE public.employees SET status = 'on_duty' WHERE id = tg.subject_guard_id;
    EXCEPTION
      WHEN SQLSTATE 'EWL01' THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        INSERT INTO public.guard_request_audit
          (request_id, from_status, to_status, actor_id, actor_role, reason)
        SELECT gr.id, gr.status, gr.status, NULL, 'cron', 'materialization blocked: licence expired (return from day off)'
        FROM   public.guard_requests gr
        WHERE  gr.id = tg.request_id
        AND    NOT EXISTS (
          SELECT 1 FROM public.guard_request_audit a
          WHERE  a.request_id = gr.id
          AND    a.reason LIKE 'materialization blocked:%'
        );
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows > 0 THEN
          out_event := 'blocked_licence_return'; out_request_id := tg.request_id; out_guard_status := NULL;
          RETURN NEXT;
        END IF;
      WHEN lock_not_available OR deadlock_detected THEN
        DELETE FROM tmp_returned_guards x WHERE x.request_id = tg.request_id;
        RAISE LOG 'cron_materialize_due_requests: auto-return of request % left for the next run (SQLSTATE %)', tg.request_id, SQLSTATE;
    END;
  END LOOP;

  RETURN QUERY
  SELECT 'auto_returned'::text, t.request_id, NULL::text
  FROM   tmp_returned_guards t;

  DROP TABLE IF EXISTS tmp_returned_guards;
END;
$function$;

REVOKE ALL ON FUNCTION public.cron_materialize_due_requests(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cron_materialize_due_requests(boolean) TO service_role;
COMMENT ON FUNCTION public.cron_materialize_due_requests(boolean) IS $cmt$Called by the guard-requests-materialize Vercel cron route (NOT pg_cron since 2026-08). Materializes approved guard_requests due in the 3-day catch-up window, auto-returns Swap/Consec day-offs, stamps blocked-materialization breadcrumbs — and returns one row per event for the route to fan notifications out from (no notification INSERTs here). p_emit_store_closed (default false = skip-only, the old route): when true a transfer whose target store has closed is breadcrumbed once and returned as blocked_store_closed, including one that closes between discovery and the loop (EWT02, same run). A request whose materialize raises EWT03 (changed while waiting), EWT04 / 55P03 (a store or guard row stayed locked) or 40P01 (deadlock) is left approved for the next run (one RAISE LOG line: request id and SQLSTATE; no event) and never aborts the other requests, the breadcrumbs or the auto-returns. It also gets a row in guard_request_materialize_deferrals (server-only; never the user-writable audit table), which keeps it selectable after start_date has left the 3-day window until it materializes, is cancelled / un-approved, is blocked or its period is over (vacation_leave: end_date < today; swap day-off: start_date < today - 4; consecutive day-off: start_date < today - 5; transfers never expire), plus ONE informational audit row 'materialization deferred: record busy or request changed (SQLSTATE <code>)' (actor cron). A deferred request whose period is over is not applied: ONE audit row 'materialization expired: period over while deferred', its deferral row deleted, no event.$cmt$;

CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '600s'
AS $function$
DECLARE
  v_direct    int := 0;
  v_prev      int := 0;
  v_name      int := 0;
  v_inserted  int := 0;
  v_changes   jsonb := '{}'::jsonb;
  v_status_tr jsonb := '[]'::jsonb;
  v_samp_stat jsonb := '[]'::jsonb;
  v_samp_det  jsonb := '[]'::jsonb;
  v_code_supp int := 0;
  v_samp_code jsonb := '[]'::jsonb;
  v_samp_exit jsonb := '[]'::jsonb;
  v_exit_ins  int := 0;
  v_post      jsonb := null;
  v_terminal  text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  -- prior-code marker bookkeeping (see header)
  v_marker_ins int := 0;
  v_resyncs    int := 0;
  v_lost       int := 0;
  -- movement filing (2026-08-12 root-cause fix — see header)
  v_system_actor uuid   := '00000000-0000-0000-0000-0000000005a5';
  v_run_date     date   := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_out_statuses text[] := ARRAY[
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_educational_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave','on_training_leave',
    'suspended','under_investigation','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_would   int   := 0;
  v_mv_filed   int   := 0;
  v_mv_no_det  int   := 0;
  v_mv_dup     int   := 0;
  v_samp_mv    jsonb := '[]'::jsonb;
  -- AWOL-date dating (20261103140100): the AWOL out-statuses whose movement may be dated by the
  -- sheet's AWOL Date, and the counters for how many were (would be) filed that way.
  v_awol_statuses text[] := ARRAY['awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_awol_would int := 0;
  v_mv_awol_dated int := 0;
  -- Return filing (20261105120100): the guards the sheet moves OFF an out-status back to duty. Counters, samples, and the loop record.
  v_ret_would  int   := 0;
  v_ret_no_det int   := 0;
  v_ret_filed  int   := 0;
  v_samp_ret   jsonb := '[]'::jsonb;
  v_ret        record;
  -- Import stamp (20261108120100): one moment taken AFTER the employees UPDATEs hold their row locks (apply only); see the
  -- block before "File the movements".
  v_flip_at    timestamptz;
  -- expired-licence duty block (plan 2026-11-17): every in-scope person this run puts on a posted status whose licence is expired / missing, COMPLETE (no cap)
  v_lic_blocked jsonb := '[]'::jsonb;
  v_lic_total   int := 0;
BEGIN
  CREATE TEMP TABLE _roster_in (
    row_id              serial PRIMARY KEY,
    name                text,
    guard_code          text,
    prev_codes          text[] NOT NULL DEFAULT '{}',
    status              text,
    birth_date          date,
    height_feet         int,
    height_inches       int,
    gender              text,
    civil_status        text,
    religion            text,
    educational_attainment text,
    contact_number      text,
    email               text,
    street              text,
    city                text,
    date_hired          date,
    sss_number          text,
    bir_tin             text,
    philhealth_prn      text,
    atm_number          text,
    net_worth           numeric,
    detachment_id       uuid,
    date_resigned       date,
    date_dismissed      date,
    date_backed_out     date,
    awol_date           date,
    matched_employee_id uuid,
    match_via           text,
    -- The employee's previous_guard_codes as they stood BEFORE this run, the
    -- code the prev_code branch is about to rename away, and (apply only) the
    -- id of the employee this row INSERTed. All three feed the marker set.
    prev_before          text[] NOT NULL DEFAULT '{}',
    superseded_code      text,
    inserted_employee_id uuid
  ) ON COMMIT DROP;

  -- One row per (employee, code) that must end this run visible in the array.
  CREATE TEMP TABLE _prior_code_desired (
    employee_id uuid,
    row_id      int,
    code        text
  ) ON COMMIT DROP;

  -- One row per guard whose sheet status moves them ONTO an out-guard status
  -- (movement filing, see header). Populated BEFORE the apply UPDATEs so
  -- old_status/old_det are the real pre-run values.
  CREATE TEMP TABLE _movement_targets (
    employee_id uuid PRIMARY KEY,
    new_status  text NOT NULL,
    old_status  text,
    old_det     uuid,
    new_det     uuid,
    -- the movement's effective_date: the sheet's AWOL Date when it is trustworthy
    -- (dated = true, AWOL out-statuses only), else the run date. Decided ONCE here, before the
    -- apply UPDATEs, so dry run, apply and the same-day duplicate check all use the same date.
    eff_date    date NOT NULL,
    dated       boolean NOT NULL DEFAULT false
  ) ON COMMIT DROP;

  -- One row per matched guard whose sheet status moves them OFF an out-guard status back to duty (on_duty / borrowed),
  -- the pair statistics arm D used to infer. Populated in the report section, before the apply UPDATEs, so old_status/old_det
  -- are the real pre-run values. It feeds the dry-run counters and samples and the prior_detachment_id of a filed return;
  -- the apply itself files from the status flips that actually happened (see "Return filing" below), never from this table.
  CREATE TEMP TABLE _return_targets (
    employee_id uuid PRIMARY KEY,
    old_status  text NOT NULL,
    new_status  text NOT NULL,
    old_det     uuid,
    new_det     uuid
  ) ON COMMIT DROP;

  INSERT INTO _roster_in (
    name, guard_code, prev_codes, status, birth_date, height_feet, height_inches,
    gender, civil_status, religion, educational_attainment, contact_number, email,
    street, city, date_hired, sss_number, bir_tin, philhealth_prn, atm_number,
    net_worth, detachment_id, date_resigned, date_dismissed, date_backed_out, awol_date
  )
  SELECT
    NULLIF(r->>'name',''),
    NULLIF(r->>'guard_code',''),
    COALESCE(ARRAY(SELECT jsonb_array_elements_text(r->'prev_codes')), '{}')::text[],
    NULLIF(r->>'status',''),
    NULLIF(r->>'birth_date','')::date,
    NULLIF(r->>'height_feet','')::int,
    NULLIF(r->>'height_inches','')::int,
    NULLIF(r->>'gender',''),
    NULLIF(r->>'civil_status',''),
    NULLIF(r->>'religion',''),
    NULLIF(r->>'educational_attainment',''),
    NULLIF(r->>'contact_number',''),
    NULLIF(r->>'email',''),
    NULLIF(r->>'street',''),
    NULLIF(r->>'city',''),
    NULLIF(r->>'date_hired','')::date,
    NULLIF(r->>'sss_number',''),
    NULLIF(r->>'bir_tin',''),
    NULLIF(r->>'philhealth_prn',''),
    NULLIF(r->>'atm_number',''),
    NULLIF(r->>'net_worth','')::numeric,
    NULLIF(r->>'detachment_id','')::uuid,
    NULLIF(r->>'date_resigned','')::date,
    NULLIF(r->>'date_dismissed','')::date,
    NULLIF(r->>'date_backed_out','')::date,
    NULLIF(r->>'awol_date','')::date
  FROM jsonb_array_elements(payload) r;

  UPDATE _roster_in i SET matched_employee_id = e.id, match_via = 'direct'
  FROM public.employees e
  WHERE i.guard_code IS NOT NULL AND e.guard_code = i.guard_code;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'prev_code'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON e.guard_code = ANY(i2.prev_codes)
    WHERE i2.matched_employee_id IS NULL
      AND i2.guard_code IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
    ORDER BY i2.row_id, e.guard_code DESC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'name'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON lower(trim(e.full_name)) = lower(trim(i2.name))
    WHERE i2.matched_employee_id IS NULL
      AND i2.name IS NOT NULL
      AND (
        i2.guard_code IS NULL
        OR NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
      )
    ORDER BY i2.row_id, e.created_at ASC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.email = i.email
        AND (i.matched_employee_id IS NULL OR e.id <> i.matched_employee_id)
    );

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND i.row_id > (
      SELECT MIN(i2.row_id) FROM _roster_in i2 WHERE i2.email = i.email
    );

  -- ── prior-code markers: snapshot ──────────────────────────────────────────
  -- Must run BEFORE the apply block, which mutates both of the things captured
  -- here (previous_guard_codes on every branch, guard_code on prev_code).
  UPDATE _roster_in i SET
    prev_before     = COALESCE(e.previous_guard_codes, '{}'),
    superseded_code = CASE WHEN i.match_via = 'prev_code'
                            AND e.guard_code IS NOT NULL
                            AND e.guard_code <> i.guard_code
                           THEN e.guard_code END
  FROM public.employees e
  WHERE e.id = i.matched_employee_id;

  -- Desired set, matched rows: pre-run array ∪ sheet prev_codes ∪ the
  -- superseded code, minus the code the employee will END the run with, minus
  -- codes that already have a backing closed episode (same guard as
  -- 20260728010600). Note the final-code test mirrors the apply UPDATEs: the
  -- prev_code branch ends on i.guard_code, every other branch keeps e.guard_code
  -- (name-matched rows deliberately do NOT adopt the sheet code — invariant #16).
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT i.matched_employee_id, i.row_id, c.code
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  CROSS JOIN LATERAL unnest(
    i.prev_before
    || COALESCE(i.prev_codes, '{}'::text[])
    || CASE WHEN i.superseded_code IS NOT NULL THEN ARRAY[i.superseded_code] ELSE '{}'::text[] END
  ) AS c(code)
  WHERE c.code IS NOT NULL AND c.code <> ''
    AND c.code <> CASE WHEN i.match_via = 'prev_code' THEN i.guard_code
                       ELSE COALESCE(e.guard_code, '') END
    AND NOT EXISTS (
      SELECT 1 FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = i.matched_employee_id
        AND ep.guard_code = c.code
        AND ep.exit_reason IS NOT NULL);

  -- Desired set, rows about to be INSERTed: the employee id is unknown until
  -- apply (resolved below), and a brand-new employee has no closed episodes, so
  -- every non-empty prev_code needs a marker. Without one, _episode_open_on_insert
  -- wipes the array inside the INSERT itself.
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT NULL::uuid, i.row_id, c.code
  FROM _roster_in i
  CROSS JOIN LATERAL unnest(COALESCE(i.prev_codes, '{}'::text[])) AS c(code)
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND c.code IS NOT NULL AND c.code <> ''
    AND c.code IS DISTINCT FROM i.guard_code;

  -- Prospective count; replaced with the real ROW_COUNT on apply.
  SELECT count(*) INTO v_marker_ins
  FROM (
    SELECT DISTINCT COALESCE(employee_id::text, 'row:' || row_id) AS k, code
    FROM _prior_code_desired
  ) m;

  SELECT
    COUNT(*) FILTER (WHERE match_via = 'direct'),
    COUNT(*) FILTER (WHERE match_via = 'prev_code'),
    COUNT(*) FILTER (WHERE match_via = 'name'),
    COUNT(*) FILTER (WHERE matched_employee_id IS NULL
                     AND (guard_code IS NOT NULL OR name IS NOT NULL))
  INTO v_direct, v_prev, v_name, v_inserted
  FROM _roster_in;

  SELECT jsonb_build_object(
    'matched',          count(*),
    'status',           count(*) FILTER (WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),
    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'gender',           count(*) FILTER (WHERE i.gender IS NOT NULL AND i.gender IS DISTINCT FROM e.gender),
    'civil_status',     count(*) FILTER (WHERE i.civil_status IS NOT NULL AND i.civil_status IS DISTINCT FROM e.civil_status),
    'religion',         count(*) FILTER (WHERE i.religion IS NOT NULL AND i.religion IS DISTINCT FROM e.religion),
    'birth_date',       count(*) FILTER (WHERE i.birth_date IS NOT NULL AND i.birth_date IS DISTINCT FROM e.birth_date),
    'educational_attainment', count(*) FILTER (WHERE i.educational_attainment IS NOT NULL AND i.educational_attainment IS DISTINCT FROM e.educational_attainment),
    'contact_number',   count(*) FILTER (WHERE i.contact_number IS NOT NULL AND i.contact_number IS DISTINCT FROM e.contact_number),
    'email',            count(*) FILTER (WHERE i.email IS NOT NULL AND i.email IS DISTINCT FROM e.email),
    'sss_number',       count(*) FILTER (WHERE i.sss_number IS NOT NULL AND i.sss_number IS DISTINCT FROM e.sss_number),
    'bir_tin',          count(*) FILTER (WHERE i.bir_tin IS NOT NULL AND i.bir_tin IS DISTINCT FROM e.bir_tin),
    'philhealth_prn',   count(*) FILTER (WHERE i.philhealth_prn IS NOT NULL AND i.philhealth_prn IS DISTINCT FROM e.philhealth_prn),
    'atm_number',       count(*) FILTER (WHERE i.atm_number IS NOT NULL AND i.atm_number IS DISTINCT FROM e.atm_number),
    'net_worth',        count(*) FILTER (WHERE i.net_worth IS NOT NULL AND i.net_worth IS DISTINCT FROM e.net_worth),
    'start_date',       count(*) FILTER (WHERE i.date_hired IS NOT NULL AND i.date_hired IS DISTINCT FROM e.start_date),
    'end_date',         count(*) FILTER (WHERE (CASE
                                             WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                             THEN COALESCE(public._reseed_exit_date(
                                                    COALESCE(i.status, e.status),
                                                    COALESCE(i.date_hired, e.start_date),
                                                    i.date_resigned, i.date_dismissed,
                                                    i.date_backed_out, i.awol_date), e.end_date)
                                             ELSE NULL END) IS DISTINCT FROM e.end_date),
    'height',           count(*) FILTER (WHERE (i.height_feet IS NOT NULL AND i.height_feet IS DISTINCT FROM e.height_feet)
                                            OR (i.height_inches IS NOT NULL AND i.height_inches IS DISTINCT FROM e.height_inches))
  )
  INTO v_changes
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id;

  SELECT COALESCE(jsonb_agg(t ORDER BY (t->>'n')::int DESC), '[]'::jsonb)
  INTO v_status_tr
  FROM (
    SELECT jsonb_build_object('from', e.status, 'to', i.status, 'n', count(*)) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    GROUP BY e.status, i.status
    ORDER BY count(*) DESC
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_stat
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', e.status, 'new', i.status) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_det
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', od.name, 'new', nd.name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    LEFT JOIN public.detachments od ON od.id = e.detachment_id
    LEFT JOIN public.detachments nd ON nd.id = i.detachment_id
    WHERE i.detachment_id IS NOT NULL
      AND e.detachment_id IS NOT NULL
      AND i.detachment_id <> e.detachment_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_exit
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'status', COALESCE(i.status, e.status),
                              'old', e.end_date, 'new', x.d,
                              'days_off', CASE WHEN e.end_date IS NOT NULL
                                               THEN x.d - e.end_date END) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    CROSS JOIN LATERAL (
      SELECT public._reseed_exit_date(
               COALESCE(i.status, e.status),
               COALESCE(i.date_hired, e.start_date),
               i.date_resigned, i.date_dismissed, i.date_backed_out, i.awol_date) AS d
    ) x
    WHERE x.d IS NOT NULL AND x.d IS DISTINCT FROM e.end_date
    ORDER BY (CASE WHEN e.end_date IS NULL THEN 0 ELSE abs(x.d - e.end_date) END) DESC,
             e.guard_code
    LIMIT 25
  ) s;

  -- Movement filing targets: sheet moves a MATCHED guard onto one of the 13
  -- out-guard tracker statuses (IS DISTINCT FROM → real change only, so the
  -- pre-existing orphan stock is untouched). Runs in the report section, i.e.
  -- before IF p_apply, so e.status/e.detachment_id are pre-apply values —
  -- both for the prior_* snapshot and for the dry-run would_file count.
  -- AWOL out-statuses: the effective_date is the sheet's AWOL Date when
  -- _reseed_trusted_awol_date() accepts it. Its inputs are the PRE-apply snapshots: the PHT date of
  -- the guard's latest status change (employees_status_audit — the apply below writes a new row at
  -- now(), which would wrongly reject every date) and the guard's employment start (post-apply
  -- start_date, and the open episode, whichever is later).
  INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
  SELECT i.matched_employee_id, i.status, e.status, e.detachment_id,
         COALESCE(i.detachment_id, e.detachment_id),
         COALESCE(x.d, v_run_date), x.d IS NOT NULL
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  LEFT JOIN LATERAL (
    SELECT public._reseed_trusted_awol_date(
             i.awol_date, v_run_date,
             (SELECT (max(a.changed_at) AT TIME ZONE 'Asia/Manila')::date
                FROM public.employees_status_audit a WHERE a.employee_id = e.id),
             GREATEST(COALESCE(i.date_hired, e.start_date),
                      (SELECT max(ep.start_date) FROM public.employee_employment_episodes ep
                        WHERE ep.employee_id = e.id AND ep.end_date IS NULL
                          AND ep.source <> 'legacy_array'))) AS d
    WHERE i.status = ANY(v_awol_statuses)
  ) x ON true
  WHERE i.status IS NOT NULL
    AND i.status IS DISTINCT FROM e.status
    AND i.status = ANY(v_out_statuses)
  ON CONFLICT (employee_id) DO NOTHING;

  SELECT
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL),
    count(*) FILTER (WHERE t.new_det IS NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NOT NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL AND t.dated)
  INTO v_mv_would, v_mv_no_det, v_mv_dup, v_mv_awol_would
  FROM _movement_targets t
  LEFT JOIN LATERAL (
    SELECT r.id FROM public.guard_movement_reports r
    WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
      AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
    LIMIT 1
  ) d ON true;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_samp_mv
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'type', t.new_status, 'from', t.old_status,
                              'effective_date', t.eff_date, 'dated', t.dated) AS x
    FROM _movement_targets t
    JOIN public.employees e ON e.id = t.employee_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  -- Return targets: sheet moves a MATCHED guard off one of the 13 out-statuses onto on_duty / borrowed. Pre-apply values,
  -- like _movement_targets. new_det = the detachment the apply UPDATEs leave the guard on (a sheet row without a detachment keeps
  -- the guard's own), the same rule _movement_targets uses. Insert-branch (new) employees never qualify: they have no prior status.
  -- ON CONFLICT: a guard on two qualifying sheet rows keeps one target.
  INSERT INTO _return_targets (employee_id, old_status, new_status, old_det, new_det)
  SELECT i.matched_employee_id, e.status, i.status, e.detachment_id,
         COALESCE(i.detachment_id, e.detachment_id)
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.status IN ('on_duty', 'borrowed')
    AND e.status = ANY(v_out_statuses)
  ON CONFLICT (employee_id) DO NOTHING;

  SELECT count(*) FILTER (WHERE t.new_det IS NOT NULL),
         count(*) FILTER (WHERE t.new_det IS NULL)
  INTO v_ret_would, v_ret_no_det
  FROM _return_targets t;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_samp_ret
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'type', CASE t.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END,
                              'from', t.old_status, 'to', t.new_status,
                              'filed', t.new_det IS NOT NULL) AS x
    FROM _return_targets t
    JOIN public.employees e ON e.id = t.employee_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT count(*) INTO v_exit_ins
  FROM _roster_in i
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                                 i.date_resigned, i.date_dismissed,
                                 i.date_backed_out, i.awol_date) IS NOT NULL;

  SELECT count(*) INTO v_code_supp
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
    AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_code
  FROM (
    SELECT jsonb_build_object('db_code', e.guard_code, 'sheet_code', i.guard_code,
                              'name', e.full_name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
      AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code
    ORDER BY e.guard_code
    LIMIT 200
  ) s;

  -- prospective on a dry run and the same list on apply (computed from _roster_in before any write): the reseed never skips and never raises for a licence
  -- on apply the matched employee rows are locked FIRST (id order, like every other multi-row employee writer): the list below then reads the rows the
  -- UPDATEs write, so an HR licence edit that committed while this waited is listed, never posted unreported under the bulk grant
  IF p_apply THEN
    PERFORM 1 FROM public.employees e
     WHERE e.id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL)
     ORDER BY e.id FOR UPDATE;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('guard_code', x.code, 'name', x.nm, 'employee_type', x.typ, 'state', x.v, 'licence_expiry_date', x.exp)
                            ORDER BY x.code NULLS LAST, x.nm), '[]'::jsonb), count(*)::int
    INTO v_lic_blocked, v_lic_total
    FROM (
      SELECT COALESCE(e.guard_code, i.guard_code) AS code, COALESCE(e.full_name, i.name) AS nm, COALESCE(e.employee_type, 'guard') AS typ,
             e.license_expiry_date AS exp,
             public.licence_posting_verdict(e.id, COALESCE(e.employee_type, 'guard'), COALESCE(e.is_placeholder, false), e.license_expiry_date, v_run_date) AS v
        FROM _roster_in i
        LEFT JOIN public.employees e ON e.id = i.matched_employee_id
       WHERE COALESCE(i.status, CASE WHEN e.id IS NULL THEN 'for_interview' ELSE e.status END) IN ('on_duty', 'borrowed', 'issued_assignment_order')
         AND public.licence_is_posting(e.status, e.detachment_id, COALESCE(i.status, e.status, 'for_interview'),
                                       CASE WHEN e.id IS NULL THEN i.detachment_id ELSE COALESCE(i.detachment_id, e.detachment_id) END, e.id IS NULL)
    ) x
   WHERE x.v IN ('expired', 'missing');

  IF p_apply THEN
    -- a bulk grant lets every row of THIS transaction through the employees trigger; deleted right after the terminal clear below (a failed run rolls it back)
    PERFORM public.licence_grant_internal('bulk', NULL, NULL, NULL, '_reseed_employees_run');
    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'direct';

    UPDATE public.employees e SET
      guard_code              = i.guard_code,
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(
          COALESCE(e.previous_guard_codes, '{}'::text[])
          || COALESCE(i.prev_codes, '{}'::text[])
          || CASE WHEN e.guard_code IS NOT NULL AND e.guard_code <> i.guard_code
                  THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
        ) c
        WHERE c IS NOT NULL AND c <> '' AND c <> i.guard_code
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'prev_code';

    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

    INSERT INTO public.employees (
      employee_type, guard_code, full_name, status,
      birth_date, height_feet, height_inches, gender, civil_status, religion,
      educational_attainment, contact_number, email,
      street, city, detachment_id,
      sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
      start_date, end_date, previous_guard_codes
    )
    SELECT
      'guard', i.guard_code, i.name, COALESCE(i.status, 'for_interview'),
      i.birth_date, i.height_feet, i.height_inches, i.gender, i.civil_status, i.religion,
      i.educational_attainment, i.contact_number, i.email,
      i.street, i.city, i.detachment_id,
      i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
      i.date_hired,
      public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                               i.date_resigned, i.date_dismissed,
                               i.date_backed_out, i.awol_date),
      COALESCE(i.prev_codes, '{}'::text[])
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

    UPDATE public.employees e
    SET detachment_id = NULL
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
      AND e.status = ANY(v_terminal)
      AND e.detachment_id IS NOT NULL
      AND ((i.guard_code IS NOT NULL AND e.guard_code = i.guard_code)
           OR (i.guard_code IS NULL AND i.name IS NOT NULL
               AND lower(trim(e.full_name)) = lower(trim(i.name))));

    -- the last statement that writes status / store: the bulk grant ends here
    DELETE FROM public.licence_posting_grants WHERE txid = txid_current() AND kind = 'bulk';

    -- ── prior-code markers: mint ────────────────────────────────────────────
    -- Deliberately AFTER the terminal-detachment clear above, and writing to a
    -- SEPARATE column: that statement (and the INSERT before it) select rows by
    -- `matched_employee_id IS NULL`, so reusing matched_employee_id to hold the
    -- new ids would silently turn both into no-ops on a future edit.
    UPDATE _roster_in i SET inserted_employee_id = sub.eid
    FROM (
      SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
      FROM _roster_in i2
      JOIN public.employees e
        ON (i2.guard_code IS NOT NULL AND e.guard_code = i2.guard_code)
        OR (i2.guard_code IS NULL AND i2.name IS NOT NULL
            AND lower(trim(e.full_name)) = lower(trim(i2.name)))
      WHERE i2.matched_employee_id IS NULL
        AND (i2.guard_code IS NOT NULL OR i2.name IS NOT NULL)
      ORDER BY i2.row_id, e.created_at DESC
    ) sub
    WHERE i.row_id = sub.row_id;

    UPDATE _prior_code_desired d SET employee_id = i.inserted_employee_id
    FROM _roster_in i
    WHERE d.employee_id IS NULL
      AND d.row_id = i.row_id
      AND i.inserted_employee_id IS NOT NULL;

    -- Movement filing (root-cause fix, see header). Insert-branch guards —
    -- brand-new employees created this run with an out-guard status — join the
    -- target set now that their ids exist; prior_status NULL (no prior state).
    -- Same dating rule; a brand-new employee has no status history, and starts on the sheet's hire date.
    INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
    SELECT i.inserted_employee_id, i.status, NULL, NULL, i.detachment_id,
           COALESCE(x.d, v_run_date), x.d IS NOT NULL
    FROM _roster_in i
    LEFT JOIN LATERAL (
      SELECT public._reseed_trusted_awol_date(i.awol_date, v_run_date, NULL, i.date_hired) AS d
      WHERE i.status = ANY(v_awol_statuses)
    ) x ON true
    WHERE i.inserted_employee_id IS NOT NULL
      AND i.matched_employee_id IS NULL
      AND i.status IS NOT NULL
      AND i.status = ANY(v_out_statuses)
    ON CONFLICT (employee_id) DO NOTHING;

    -- Stamp after the lock (20261108120100). Every employees UPDATE above row-locks the guards it touched until this
    -- transaction ends, so a moment taken NOW is later than the commit of any writer that reached a guard first, and a writer
    -- that comes after waits for our commit and then sees the changed status. now() is the transaction START: a filing that
    -- began after it and committed before our UPDATE reached its guard would otherwise carry a LATER stamp than our flip, and
    -- the statistics (which order a flip against its neighbours by these stamps) would lose a movement_in. So the flips, the
    -- out-movements and the returns of this chunk all carry v_flip_at. The status trigger stamped this transaction's own
    -- audit rows changed_at = now(); they are still uncommitted, so no other session ever sees that value. They are the only
    -- rows of the chunk with no actor (the return loop below used to select them the same way).
    v_flip_at := clock_timestamp();
    UPDATE public.employees_status_audit a
       SET changed_at = v_flip_at
     WHERE a.changed_at = now()
       AND a.changed_by IS NULL
       AND a.employee_id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL);

    -- File the movements. Runs AFTER the employees UPDATE branches, so the
    -- status is already applied and applied_to_status = true is truthful.
    -- detachment_id is NOT NULL on guard_movement_reports → no-detachment
    -- targets are skipped (counted in skipped_no_detachment). Same-day rerun
    -- idempotency via the NOT EXISTS duplicate check; across days a rerun is
    -- naturally a no-op (status no longer distinct → never a target).
    -- expected_return stays NULL even for REQUIRES_END types: the sheet
    -- carries no dates and inventing one would be fabrication (see header).
    -- effective_date = t.eff_date (sheet AWOL Date when trusted, else the run date); the notes keep
    -- the "Auto-filed by roster reseed" prefix (the import-provenance trigger keys on it).
    -- Counted through RETURNING so awol_dated is exactly the rows that went in.
    WITH ins AS (
      INSERT INTO public.guard_movement_reports (
        guard_id, movement_type, detachment_id, effective_date,
        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
        prior_status, prior_detachment_id, notes, created_at
      )
      SELECT t.employee_id, t.new_status, t.new_det, t.eff_date,
             v_system_actor, 'acknowledged', v_system_actor, v_flip_at, true,
             t.old_status, t.old_det,
             'Auto-filed by roster reseed — sheet moved status '
               || COALESCE(t.old_status, '(new employee)') || ' → ' || t.new_status
               || CASE WHEN t.dated
                       THEN '; effective date = sheet AWOL Date'
                       ELSE '; sheet carries no dates, effective date = reseed run date' END,
             v_flip_at
      FROM _movement_targets t
      WHERE t.new_det IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.guard_movement_reports r
          WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
            AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
        )
      RETURNING guard_id
    )
    SELECT count(*), count(*) FILTER (WHERE d.dated)
      INTO v_mv_filed, v_mv_awol_dated
      FROM ins JOIN _movement_targets d ON d.employee_id = ins.guard_id;

    -- Return filing (20261105120100; plan D1, [F1], [F7], [C6]). Runs AFTER the employees UPDATE branches, so the status is
    -- already applied and applied_to_status = true is truthful. It files from the status flips THIS transaction actually wrote
    -- (employees_status_audit: changed_at = v_flip_at, no actor, off an out-status onto on_duty / borrowed, for a guard of this
    -- chunk), not from _return_targets: a guard on two sheet rows can have a target whose flip the UPDATE never made, and a
    -- return filed with no flip would find no audit row and abort the whole chunk. A flip that did not happen files nothing;
    -- every flip that did is filed once (two cycles in one chunk = two audit rows = two returns). The extra NOT EXISTS keeps a
    -- second call in one transaction from filing a flip twice (the unique status_audit_id would raise); v_flip_at, a moment
    -- taken inside this call, already isolates the chunk from every other call and transaction.
    -- No same-day duplicate check ([C6]): a pending or cancelled assignment order, or an earlier cycle on the same date, must not
    -- stop a real flip from being filed. A rerun finds no flip, so it files nothing.
    -- detachment_id = the guard's CURRENT (post-apply) employees.detachment_id; NOT NULL on guard_movement_reports, so a guard
    -- left with no detachment is skipped and counted (statistics keep inferring that return). A borrowed return also names it
    -- as borrowed_to_detachment_id. prior_detachment_id = the pre-apply detachment (_return_targets, else the movement target
    -- of a guard the sheet also moves onto an out-status in this chunk; NULL when neither snapshot exists).
    -- The roster_import_movement_record trigger links each row to its audit row through eaglewatch.return_audit_id and RAISES
    -- if the row is not exactly this guard's flip, so the setting is set per row and cleared after the loop.
    v_ret_no_det := 0;
    FOR v_ret IN
      SELECT a.id AS audit_id, a.employee_id, a.old_status, a.new_status,
             COALESCE(rt.old_det, mt.old_det) AS prior_det,
             e.detachment_id AS cur_det
        FROM public.employees_status_audit a
        JOIN public.employees e ON e.id = a.employee_id
        LEFT JOIN _return_targets rt ON rt.employee_id = a.employee_id
        LEFT JOIN _movement_targets mt ON mt.employee_id = a.employee_id
       WHERE a.changed_at = v_flip_at
         AND a.changed_by IS NULL
         AND a.old_status = ANY(v_out_statuses)
         AND a.new_status IN ('on_duty', 'borrowed')
         AND a.employee_id IN (SELECT i.matched_employee_id FROM _roster_in i WHERE i.matched_employee_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM public.roster_import_movements rim WHERE rim.status_audit_id = a.id)
       ORDER BY a.id
    LOOP
      IF v_ret.cur_det IS NULL THEN
        v_ret_no_det := v_ret_no_det + 1;
        CONTINUE;
      END IF;
      PERFORM set_config('eaglewatch.return_audit_id', v_ret.audit_id::text, true);
      INSERT INTO public.guard_movement_reports (
        guard_id, movement_type, detachment_id, borrowed_to_detachment_id, effective_date,
        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
        prior_status, prior_detachment_id, notes, created_at
      ) VALUES (
        v_ret.employee_id,
        CASE v_ret.new_status WHEN 'borrowed' THEN 'on_duty_borrowed' ELSE 'assignment_order' END,
        v_ret.cur_det,
        CASE v_ret.new_status WHEN 'borrowed' THEN v_ret.cur_det END,
        v_run_date,
        v_system_actor, 'acknowledged', v_system_actor, v_flip_at, true,
        v_ret.old_status, v_ret.prior_det,
        'Auto-filed by roster reseed — sheet moved status '
          || v_ret.old_status || ' → ' || v_ret.new_status
          || '; sheet carries no dates, effective date = reseed run date',
        v_flip_at
      );
      v_ret_filed := v_ret_filed + 1;
    END LOOP;
    PERFORM set_config('eaglewatch.return_audit_id', '', true);

    -- Same shape as the ~1,000 markers that already exist (spec §1.3): dateless,
    -- source 'legacy_array', exit_reason 'unknown_legacy'. The sync trigger fires
    -- on this INSERT and DERIVES the arrays — the markers are the fix, so the
    -- RPC's own array writes above are left exactly as they were.
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, end_date, exit_reason, source, notes)
    -- The NULL dates are cast explicitly: under SELECT DISTINCT an untyped NULL
    -- resolves to text before the INSERT can coerce it to date, and the
    -- statement fails. (20260728010600 got away with bare NULLs — no DISTINCT.)
    SELECT DISTINCT d.employee_id, d.code, NULL::date, NULL::date, 'unknown_legacy', 'legacy_array',
           'prior-code marker minted by _reseed_employees_run — the roster reseed '
           || 'put this code in employees.previous_guard_codes, which is DERIVED '
           || 'from episodes; with no marker the sync trigger recomputes it away'
      FROM _prior_code_desired d
     WHERE d.employee_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_employment_episodes ep
          WHERE ep.employee_id = d.employee_id
            AND ep.guard_code = d.code
            AND ep.exit_reason IS NOT NULL)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_marker_ins = ROW_COUNT;

    -- ── prior-code markers: reverse-direction resync ────────────────────────
    -- The other way the two can disagree: episodes carry a code the stored array
    -- does not. Harmless-looking, but the code is invisible to guard-code search
    -- and to sheet/vendor matching (invariant #16) until something happens to
    -- touch that employee's episodes. Normally zero rows — the IS DISTINCT FROM
    -- makes this a no-op — it exists so a run never LEAVES a row it touched
    -- drifted in either direction. Recomputing strictly from episodes is safe
    -- because every desired code was just given a marker; the assert below
    -- aborts the chunk if that were ever untrue.
    UPDATE public.employees e
       SET previous_guard_codes = d.derived
      FROM (
        SELECT t.eid,
               COALESCE((
                 SELECT array_agg(DISTINCT ep.guard_code ORDER BY ep.guard_code DESC)
                 FROM public.employee_employment_episodes ep
                 WHERE ep.employee_id = t.eid
                   AND ep.guard_code IS NOT NULL
                   AND ep.exit_reason IS NOT NULL
                   AND ep.guard_code <> COALESCE(x.guard_code, '')
               ), '{}') AS derived
        FROM (
          SELECT DISTINCT COALESCE(i.matched_employee_id, i.inserted_employee_id) AS eid
          FROM _roster_in i
          WHERE COALESCE(i.matched_employee_id, i.inserted_employee_id) IS NOT NULL
        ) t
        JOIN public.employees x ON x.id = t.eid
      ) d
     WHERE e.id = d.eid
       AND COALESCE(e.previous_guard_codes, '{}') IS DISTINCT FROM d.derived;
    GET DIAGNOSTICS v_resyncs = ROW_COUNT;

    -- ── prior-code markers: DATA SAFETY assert ──────────────────────────────
    -- Every code this run meant to preserve must now be visible in the array.
    -- Self-relative — the desired set is built per-employee from that employee's
    -- own pre-run state — so pre-existing drift elsewhere cannot false-positive
    -- it. Raising aborts the whole chunk rather than letting codes disappear
    -- silently, which is exactly how this class hid for months.
    SELECT count(*) INTO v_lost
      FROM (SELECT DISTINCT employee_id, code FROM _prior_code_desired
             WHERE employee_id IS NOT NULL) d
      JOIN public.employees e ON e.id = d.employee_id
     WHERE d.code <> COALESCE(e.guard_code, '')
       AND NOT (d.code = ANY(COALESCE(e.previous_guard_codes, '{}')));
    IF v_lost <> 0 THEN
      RAISE EXCEPTION 'DATA SAFETY: % prior code(s) lost during reseed apply', v_lost;
    END IF;

    SELECT jsonb_build_object(
      'total_guards',    COUNT(*) FILTER (WHERE employee_type='guard'),
      'with_atm',        COUNT(*) FILTER (WHERE employee_type='guard' AND atm_number IS NOT NULL),
      'with_prev_codes', COUNT(*) FILTER (WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0),
      'with_sss',        COUNT(*) FILTER (WHERE employee_type='guard' AND sss_number IS NOT NULL),
      'with_gender',     COUNT(*) FILTER (WHERE employee_type='guard' AND gender IS NOT NULL),
      'with_detachment', COUNT(*) FILTER (WHERE employee_type='guard' AND detachment_id IS NOT NULL),
      'terminal_no_end_date', (
        SELECT COUNT(*) FROM public.employee_employment_episodes
        WHERE exit_reason IS NOT NULL AND end_date IS NULL
          AND source <> 'legacy_array'),
      -- Global drift, both directions. Both read 0 today; either going non-zero
      -- means a path is still writing the array without a marker (or writing the
      -- array behind the trigger's back). Same predicates as v_prior_code_orphans.
      'prior_code_orphans', (
        SELECT COUNT(*) FROM public.employees e2
        CROSS JOIN LATERAL unnest(COALESCE(e2.previous_guard_codes, '{}')) AS c(code)
        WHERE c.code IS NOT NULL AND c.code <> ''
          AND c.code <> COALESCE(e2.guard_code, '')
          AND NOT EXISTS (
            SELECT 1 FROM public.employee_employment_episodes ep
            WHERE ep.employee_id = e2.id AND ep.guard_code = c.code
              AND ep.exit_reason IS NOT NULL)),
      'prior_code_underived', (
        SELECT COUNT(*) FROM (
          SELECT DISTINCT ep.employee_id, ep.guard_code
          FROM public.employee_employment_episodes ep
          JOIN public.employees e3 ON e3.id = ep.employee_id
          WHERE ep.guard_code IS NOT NULL AND ep.exit_reason IS NOT NULL
            AND ep.guard_code <> COALESCE(e3.guard_code, '')
            AND NOT (ep.guard_code = ANY(COALESCE(e3.previous_guard_codes, '{}')))) z)
    )
    INTO v_post
    FROM public.employees;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'licence_blocked_on_duty', v_lic_blocked,
    'licence_blocked_total', v_lic_total,
    'match', jsonb_build_object('direct', v_direct, 'prev_code', v_prev, 'name', v_name, 'inserted', v_inserted),
    'changes', v_changes,
    'exit_date_on_insert', v_exit_ins,
    'status_transitions', v_status_tr,
    'name_code_suppressed', v_code_supp,
    -- Prospective on dry-run, actual on apply. Additive keys — existing runner
    -- and report scripts read the result with .get() and are unaffected.
    'prior_code_markers', v_marker_ins,
    'prior_code_resyncs', v_resyncs,
    -- movements block: would_file is prospective (matched rows, computed pre-
    -- apply); filed is the actual apply-path row count (includes insert-branch
    -- guards). Additive keys — runners read with .get().
    'movements', jsonb_build_object(
      'would_file', v_mv_would,
      'filed', v_mv_filed,
      'would_awol_date', v_mv_awol_would,
      'awol_dated', v_mv_awol_dated,
      'skipped_no_detachment', v_mv_no_det,
      'skipped_duplicate', v_mv_dup,
      -- returns to duty (20261105120100): returns_would_file is prospective (matched rows, pre-apply, from _return_targets);
      -- returns_filed is the actual apply-path row count; returns_skipped_no_detachment is prospective on a dry run and the
      -- number of actual flips left unfiled for want of a detachment on apply.
      'returns_would_file', v_ret_would,
      'returns_filed', v_ret_filed,
      'returns_skipped_no_detachment', v_ret_no_det),
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv, 'returns', v_samp_ret),
    'post', v_post
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb,boolean) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 7. postcondition (catalog only; this migration's own objects)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: reads only catalog entries this migration just created; it names no production row and holds on a from-zero replay exactly as on production.
DO $post_wired$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'trg_guard_requests_licence_override_clear'
                  AND t.tgenabled = 'O' AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 0 AND (t.tgtype & 16) = 16) THEN
    v_bad := v_bad || 'override-clear trigger is missing, disabled or not AFTER UPDATE FOR EACH ROW; ';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.guard_request_licence_overrides'::regclass) THEN v_bad := v_bad || 'overrides table has RLS off; '; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.role_table_grants g WHERE g.table_schema = 'public' AND g.table_name = 'guard_request_licence_overrides'
              AND g.grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC')) THEN
    v_bad := v_bad || 'overrides table has a session grant; ';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('licence_grant_reversal', 'licence_grant_reversal_request', 'licence_request_override_set', 'licence_request_override_clear',
                                'hr_apply_employee_posting', 'hr_create_employee') LOOP
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' has no search_path; '; END IF;
    IF r.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; ';
    END IF;
    IF r.proname = 'licence_request_override_clear' AND EXISTS (SELECT 1 FROM aclexplode(coalesce(r.proacl, '{}')) a WHERE a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('authenticated', 'service_role'))) THEN
      v_bad := v_bad || 'licence_request_override_clear is executable by a session role; ';
    END IF;
  END LOOP;
  -- the three changed signatures have no stale overload left behind
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('bulk_undo_guard_movement_rows', 'gm_return_borrowed', 'gm_revert_request_restoring_guard')) <> 3 THEN
    v_bad := v_bad || 'a restated function has a stale overload; ';
  END IF;
  -- every restated writer keeps its pinned search_path and has no PUBLIC/anon EXECUTE
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('gm_file_movement', 'gm_commit_transition', 'bulk_apply_guard_movement', 'bulk_undo_guard_movement_rows', 'bulk_undo_guard_movement',
                                'gm_return_borrowed', 'cron_return_due_borrowed', 'apply_awol_unverified', 'revert_awol_unverified', 'gm_revert_request_restoring_guard',
                                'guard_request_transition', 'materialize_one_request', 'cron_materialize_due_requests', '_reseed_employees_run') LOOP
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; ';
    END IF;
  END LOOP;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'licence_posting_wired_paths postcondition failed: %', v_bad;
  END IF;
END
$post_wired$;
