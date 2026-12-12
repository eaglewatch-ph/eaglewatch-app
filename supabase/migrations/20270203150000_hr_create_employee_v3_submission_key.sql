-- #3383 file A (additive; applied BEFORE the merge): hr_create_employee_v3, the HR "create employee" write with a per-form-submission key, and employee_work_experience.imported_from_application.
-- Two submissions of the same form (a double click, or a retry after a lost response) could both pass the action's duplicate lookup (an unlocked pre-read) and each commit a separate employee +
-- `new_guard` movement through hr_create_employee_v2. The form now sends one stable key per form instance; a repeat of the SAME key returns the first create and writes nothing.
-- A new name, so the previous deploy (which calls hr_create_employee_v2, untouched here) never meets a changed function.
--   * v3 is a thin wrapper: it takes the key's lock, answers a repeat from public.employee_create_submissions, and otherwise CALLS hr_create_employee_v2 (allowlist, employee_type mirror,
--     closed-store check, licence check, employee + movement insert all stay in v2's one body, so the vitests that parse v2's allowlist and position CASE still guard them). The call runs in the
--     same transaction, so the submission row and the employee commit or roll back together. v2 keeps working for the previous deploy until file B (20270203150100) revokes its session EXECUTE;
--     the DEFINER owner keeps EXECUTE, so v3 keeps working after file B. Do not drop v2 while v3 exists.
--   * SECURITY DEFINER, first statement _gm_require('section:human-resources') (the same gate as v2, before the key is touched). A NULL key is 22023.
--   * pg_advisory_xact_lock on hashtextextended('hr_create_employee:' || key, 0): two concurrent submissions of one key queue, so the second sees the first's committed row (READ COMMITTED).
--   * A repeat of a key the CALLER used, with the SAME request (request_hash = md5 of {row: p_row, application: p_application} as jsonb text, which is canonical, so key order and spacing do not
--     matter; p_application is the website application the form converts, or NULL: the key claims the application too, so a retry naming another one is a changed request), returns {status committed, id,
--     employee_status, detachment_id (the employee row now), movement_id, replayed true} and writes NOTHING. A key another signed-in editor used is refused with 42501 (a key is the caller's own
--     claim; nothing about the first create is revealed).
--   * A repeat of the caller's key whose request DIFFERS (an editor changed the form, or named another application, after a first save whose reply was lost) returns {status conflict, reason submission_changed, id: the first
--     employee} and writes NOTHING: success for the old data would silently discard the edit. The override reason is not part of the hash (it is not employee data).
--   * Deleting the created employee must not free the key (a delayed retry would create the person again): the claim stays, employee_id goes NULL (ON DELETE SET NULL), and a repeat of that key
--     returns {status conflict, reason employee_deleted} and writes NOTHING.
--   * The submission row is written ONLY on a committed create, so a licence_blocked / conflict (store_closed) reply leaves no claim and a retry with the same key (for example with an
--     override reason) still creates. A committed create replies replayed false.
--   * The licence-override audit event is written HERE, in the create's transaction (the app used to log it after the reply, so a lost reply lost the event, and a replay skipped it): when v2 recorded
--     an 'overridden' licence event (licence_posting_events, path 'hr_create_employee', the new employee id) while the mode is 'enforce' (a reason that overrode a real block; report mode blocks nothing), v3 inserts the audit_log row the app wrote (action
--     guard_movement.licence_override, resource_type employee, resource_id the employee, metadata {path: hr_create_employee, client_asserted: {ip, user_agent}}). Actor id / email / role come from the database (mirror of auditActorRole in
--     lib/audit-log.ts). The ip / user agent arguments are the CALLER's claim (v3 is EXECUTE to authenticated, so a direct caller can pass anything): they never reach the trusted audit_log.ip / user_agent columns (left NULL), only
--     metadata.client_asserted, the ip parsed as inet (a malformed one is null, never an abort) and the user agent cut to 512 characters. A replay returns before any insert, so the event exists exactly once.
--   * The mode is decided ONCE: before v2 runs, v3 reads licence_posting_settings.mode FOR SHARE (the same row licence_posting_mode() reads), so a concurrent mode switch waits for the create to commit and v2's
--     licence trigger and v3's audit decision see the same mode (a later read could see a switch that committed in between: a lost override audit row, or one for a report-mode posting).
--   * employee_work_experience.imported_from_application (uuid, NULL for every existing row) with a partial UNIQUE index on (employee_id, imported_from_application) WHERE it is not NULL: the application's free-text
--     experience import carries the application id, so the action can insert it on a first send AND on a replay and tolerate 23505 (the repo's insert-own pattern); the import is no longer lost when the first send's reply is.
--   * employee_create_submissions: RLS on, no policy, every privilege revoked; only this DEFINER function touches it.
-- BACKOUT: DROP FUNCTION public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid);  (then redeploy the previous app; the table and the column may stay). If file B was applied, first
--   GRANT EXECUTE ON FUNCTION public.hr_create_employee_v2(jsonb, text) TO authenticated;
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); no table rows are counted.
DO $pre_hrc3$
BEGIN
  IF to_regprocedure('public.hr_create_employee_v2(jsonb, text)') IS NULL OR to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION 'hr_create_employee_v3: hr_create_employee_v2 or _gm_require is missing (20270128100000 not applied)';
  END IF;
END $pre_hrc3$;

-- table-grant-ok: employee_create_submissions: no role holds any privilege and there is no policy; a row is the claim of one create-form submission, written and read only by hr_create_employee_v3 (DEFINER, owner).
CREATE TABLE IF NOT EXISTS public.employee_create_submissions (
  submission_id uuid PRIMARY KEY,
  employee_id   uuid REFERENCES public.employees(id) ON DELETE SET NULL,   -- NULL = the created employee was deleted; the claim stays so the key is never reusable
  request_hash  text NOT NULL,                                              -- md5 of {row, application} (jsonb text) of the committed request
  movement_id   uuid,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.employee_create_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_create_submissions FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.employee_create_submissions IS 'Owner-only (#3383): one row per COMMITTED create-employee form submission (key = the form instance''s submission id) with a fingerprint of the request, so a repeat of the same submission returns the first create, a changed form is refused, and a deleted employee does not free the key (employee_id NULL). Written and read only by hr_create_employee_v3.';

-- Idempotent application import (R2-B1). Nullable, no default: a metadata-only change; every existing row stays NULL, so the partial unique index below is empty today and no existing data can violate it.
ALTER TABLE public.employee_work_experience ADD COLUMN IF NOT EXISTS imported_from_application uuid;
CREATE UNIQUE INDEX IF NOT EXISTS employee_work_experience_imported_application_uidx ON public.employee_work_experience (employee_id, imported_from_application) WHERE imported_from_application IS NOT NULL;
COMMENT ON COLUMN public.employee_work_experience.imported_from_application IS 'The website application whose free-text experience this row was imported from (createEmployee); NULL for hand-entered rows. With employee_id it is unique, so a replayed create cannot import twice.';

-- An earlier draft of this file had 3 and 5 arguments; CREATE OR REPLACE with a new argument list adds an overload, so a stack that ran an earlier draft would keep a callable older v3 (no application in the claim, caller ip/agent in the trusted audit columns). Drop them first.
DO $drop_hrc3$
BEGIN
  DROP FUNCTION IF EXISTS public.hr_create_employee_v3(jsonb, text, uuid);
  DROP FUNCTION IF EXISTS public.hr_create_employee_v3(jsonb, text, uuid, text, text);
END $drop_hrc3$;

-- admin-tier-ok: hr_create_employee_v3 — the caller is gated by _gm_require('section:human-resources') (an active admin-tier HR editor); the role literals in the body are the audit_log.actor_role value it writes (same order as lib/audit-log.ts auditActorRole, tier test via has_admin_tier_role), not a role test.
-- active-gate-ok: hr_create_employee_v3 — the caller gate is _gm_require('section:human-resources') (active + admin tier); the role tests in the body only pick the audit_log.actor_role label.
CREATE OR REPLACE FUNCTION public.hr_create_employee_v3(p_row jsonb, p_override_reason text, p_submission_id uuid, p_ip text DEFAULT NULL, p_user_agent text DEFAULT NULL, p_application uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_sub    public.employee_create_submissions%ROWTYPE;
  v_hash   text;
  v_mode   text;
  v_status text;
  v_det    uuid;
  v_reply  jsonb;
  v_new    uuid;
  v_roles  text[];
  v_email  text;
  v_role   text;
  v_ip     text;
BEGIN
  PERFORM public._gm_require('section:human-resources', NULL, NULL);
  IF p_submission_id IS NULL THEN
    RAISE EXCEPTION 'hr_create_employee_v3: submission id is required' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('hr_create_employee:' || p_submission_id::text, 0));
  v_hash := md5(jsonb_build_object('row', p_row, 'application', p_application)::text);

  SELECT * INTO v_sub FROM public.employee_create_submissions WHERE submission_id = p_submission_id;
  IF FOUND THEN
    IF v_sub.created_by IS DISTINCT FROM v_uid THEN
      RAISE EXCEPTION 'hr_create_employee_v3: submission id belongs to another editor' USING ERRCODE = '42501';
    END IF;
    IF v_sub.employee_id IS NULL THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'employee_deleted');   -- the first create was deleted: nothing is written, the key stays spent
    END IF;
    IF v_sub.request_hash IS DISTINCT FROM v_hash THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'submission_changed', 'id', v_sub.employee_id);   -- the form was edited after the first save: nothing is written
    END IF;
    SELECT e.status, e.detachment_id INTO v_status, v_det FROM public.employees e WHERE e.id = v_sub.employee_id;
    RETURN jsonb_build_object('status', 'committed', 'id', v_sub.employee_id, 'employee_status', v_status, 'detachment_id', v_det, 'movement_id', v_sub.movement_id, 'replayed', true);
  END IF;

  -- The mode, once, under a share lock before v2 decides: the licence trigger in v2 reads the same row, so a concurrent switch waits for this transaction and both see this value.
  SELECT s.mode INTO v_mode FROM public.licence_posting_settings s WHERE s.id FOR SHARE;
  v_mode := coalesce(v_mode, 'report');
  v_reply := public.hr_create_employee_v2(p_row, p_override_reason);
  IF v_reply->>'status' = 'committed' THEN
    v_new := (v_reply->>'id')::uuid;
    INSERT INTO public.employee_create_submissions (submission_id, employee_id, request_hash, movement_id, created_by)
    VALUES (p_submission_id, v_new, v_hash, (v_reply->>'movement_id')::uuid, v_uid);

    -- The override audit event, in this transaction: the licence trigger spends v2's 'override' grant on the employee INSERT and records licence_posting_events outcome 'overridden' (path hr_create_employee)
    -- for the new id; that row, with the mode 'enforce' (read above, before v2), is "a reason overrode a real block" (the app's old licenceCheckBlocks: blocked AND enforce; in report mode nothing was blocked, so no event). No handler: a
    -- failed insert rolls the create back.
    IF v_mode = 'enforce' AND EXISTS (SELECT 1 FROM public.licence_posting_events e
                WHERE e.employee_id = v_new AND e.outcome = 'overridden' AND e.path = 'hr_create_employee') THEN
      SELECT p.roles, lower(coalesce(p.email, u.email)) INTO v_roles, v_email FROM public.profiles p LEFT JOIN auth.users u ON u.id = p.id WHERE p.id = v_uid;
      v_role := CASE
        WHEN 'super_admin' = ANY (coalesce(v_roles, '{}'::text[])) THEN 'super_admin'
        WHEN coalesce(array_length(v_roles, 1), 0) = 0 THEN 'anonymous'
        WHEN 'department_manager' = ANY (v_roles) THEN 'department_manager'
        WHEN public.has_admin_tier_role(v_roles) THEN 'admin'
        WHEN 'supervisor' = ANY (v_roles) THEN 'supervisor'
        WHEN 'sa' = ANY (v_roles) THEN 'sa'
        WHEN 'guard' = ANY (v_roles) THEN 'guard'
        ELSE 'anonymous' END;
      BEGIN
        v_ip := host(nullif(btrim(p_ip), '')::inet);
      EXCEPTION WHEN others THEN
        v_ip := NULL;
      END;
      -- ip / user_agent columns stay NULL: the caller's values are not evidence of the request's origin (see the header); they are kept as labelled hints only.
      INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
      VALUES (v_uid, v_email, v_role, 'guard_movement.licence_override', 'employee', v_new::text,
              jsonb_build_object('path', 'hr_create_employee', 'client_asserted', jsonb_build_object('ip', v_ip, 'user_agent', nullif(left(p_user_agent, 512), ''))));
    END IF;
    RETURN v_reply || jsonb_build_object('replayed', false);
  END IF;
  RETURN v_reply;   -- licence_blocked / conflict: nothing written, no claim on the key
END
$fn$;
COMMENT ON FUNCTION public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid) IS
  'HR create employee with a per-submission key (#3383): _gm_require(section:human-resources), then under an advisory lock on the key a repeat of a committed key by the same caller returns the first create when the request is the same (replayed true, nothing written), conflict submission_changed (with the first id) when the request differs, conflict employee_deleted when that employee was deleted since; another caller 42501; NULL key 22023. Otherwise hr_create_employee_v2 does the create and a committed result records the key and its request hash, and, when a licence override was used, writes the guard_movement.licence_override audit row in the same transaction (p_ip / p_user_agent are recorded only as client_asserted hints in metadata, the trusted columns stay NULL; the mode is read FOR SHARE before v2 so the audit decision matches the licence trigger''s). p_application (the website application being converted, or NULL) is part of the request hash. Reply as v2 plus replayed. SECURITY DEFINER, EXECUTE authenticated only.';
REVOKE ALL ON FUNCTION public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid) TO authenticated;

-- replay-ok: reads the catalog only (ACLs, pg_class); no table rows are counted.
DO $post_hrc3$
DECLARE
  v_problems text[] := ARRAY[]::text[];
BEGIN
  IF NOT has_function_privilege('authenticated', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE') THEN v_problems := v_problems || format('authenticated cannot execute hr_create_employee_v3'); END IF;
  IF has_function_privilege('anon', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE') OR has_function_privilege('public', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE') THEN
    v_problems := v_problems || format('anon / PUBLIC can execute hr_create_employee_v3');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'hr_create_employee_v3' AND p.oid <> 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)'::regprocedure) THEN
    v_problems := v_problems || format('an older hr_create_employee_v3 overload still exists');
  END IF;
  IF has_table_privilege('authenticated', 'public.employee_create_submissions', 'SELECT, INSERT, UPDATE, DELETE') OR has_table_privilege('anon', 'public.employee_create_submissions', 'SELECT, INSERT, UPDATE, DELETE') THEN
    v_problems := v_problems || format('a session role holds a privilege on employee_create_submissions');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.employee_create_submissions'::regclass AND c.contype = 'f' AND c.confdeltype = 'n') THEN
    v_problems := v_problems || format('employee_create_submissions.employee_id is not ON DELETE SET NULL (a deleted employee would free or block the key)');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid = 'public.employee_work_experience_imported_application_uidx'::regclass AND i.indisunique) THEN
    v_problems := v_problems || format('the unique index on employee_work_experience (employee_id, imported_from_application) is missing');
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.employee_create_submissions'::regclass) THEN v_problems := v_problems || format('RLS is off on employee_create_submissions'); END IF;
  IF array_length(v_problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'hr_create_employee_v3: % postcondition(s) failed:\n  - %', array_length(v_problems, 1), array_to_string(v_problems, E'\n  - ');
  END IF;
END $post_hrc3$;
