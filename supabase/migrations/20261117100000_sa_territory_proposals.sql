-- SA territory map, PR B (proposals, no apply): docs/superpowers/plans/2026-11-11-sa-territory-map.md (decisions 3, 5, 7, 8, 9;
-- "Schema -> PR B"; Codex R1/R2 and Fable resolutions).
--
-- WHAT. Two tables for admin-built "what if" territory proposals, seven SECURITY DEFINER mutation functions, the guard triggers that
-- make the lifecycle tamper-proof, and RLS + grants.
--   sa_territory_proposals      one named proposal per client: status draft -> applied | discarded (applied is stamped by PR C only).
--   sa_territory_proposal_rows  one MOVE per (proposal, store): proposed_employee_id (an existing SA) OR proposed_sa_label (an SA not in
--       the app yet, drawn "TBD", blocks Apply), plus base_employee_ids = the store's clean SA state when the row was written ('{}' or
--       '{one id}'), derived SERVER-SIDE, never from the caller. A row is stale when the store's current state no longer equals its base.
-- Nothing here writes detachment_supervisors / sa_store_assignments (invariant #11). Apply is PR C.
--
-- WRITE PATH. Tables: `authenticated` and `service_role` hold SELECT only; no INSERT/UPDATE/DELETE policy exists. Every mutation goes
-- through the functions below, which are SECURITY DEFINER, service_role-only (revoked from PUBLIC, anon, authenticated) and called from
-- server actions that have already passed requireAdmin() + requireSectionEdit('reports-sa', ...). Section rights live in app code (no SQL
-- helper exists, same decision as 20261005120000:546-548); the DB re-verifies the ACCOUNT: every function's first statement checks that
-- p_actor's profile is status 'active' with an admin-tier role (has_admin_tier_role), else 42501 and nothing written. created_by is
-- stamped from p_actor, never from client input. This is an intentional exception to "tables carry write policies" (h27/h29).
--
-- ERRORS (stable messages, standard SQLSTATEs only, so no entry in the custom-SQLSTATE census):
--   42501  'sa_territory: actor is not an active admin-tier user' | guard-trigger refusals (forged lifecycle, applied rows, TRUNCATE)
--   P0002  'sa_territory: proposal_not_found'
--   55000  'sa_territory: proposal_not_draft'
--   23505  'sa_territory: duplicate_name'           (another draft of this client has the name, case/space-insensitive)
--   22023  'sa_territory: <code>' with code one of invalid_name, invalid_note, unknown_client, invalid_label, missing_target,
--          ambiguous_target, store_not_eligible, terminated_store, needs_review, target_not_found, target_not_sa, inactive_target,
--          invalid_rows, duplicate_store; import_rows refuses the WHOLE batch with 'sa_territory: import_rejected' and a DETAIL json
--          array [{index, detachment_id, problem}] listing every refused row.
--
-- VALIDATION lives ONLY in set_row and import_rows (eligibility, clean state, target). clear_rows, discard_proposal and rename_proposal
-- never look at the store, so a row whose store has since been terminated / closed / moved to another client can always be removed and its
-- proposal discarded. rebase_rows refreshes the bases of stale rows and FLAGS (never raises on) rows whose store is no longer eligible
-- or is now "needs review"; it returns {rebased, ineligible, needs_review}.
--   * Eligible store = sa_territory_eligible_stores(client) (PR A; decision 7).
--   * Clean state (decision 5): no Security Assistant-position row, or exactly one whose employee is employee_type 'sa', and no
--     employee_type 'sa' row under another position. Anything else is "needs review": refused as a target, flagged by rebase.
--   * Target: an existing employee with employee_type 'sa' whose status is not in sa_territory_inactive_statuses(), the SQL mirror of
--     EMPLOYEE_INACTIVE_STATUSES (lib/employee-statuses.ts); lib/sa-territories/__tests__/inactive-status-parity.test.ts keeps them equal.
--
-- GUARD TRIGGERS (all fire for every role, owner and service_role included; owner maintenance disables a trigger explicitly):
--   * proposals BEFORE INSERT/UPDATE/DELETE: an INSERT, or a change of a lifecycle column (id, client_id, status, created_by, applied_by,
--     applied_at, apply_result), is refused unless the transaction-local flag app.sa_territory_fn = '1' is set. The sa_territory_*
--     functions set it for the write and clear it again; PR C's sa_territory_apply sets the same flag for the draft -> applied stamp.
--     (The flag is a speed bump for the privileged paths, not a security boundary: the real boundary is that no session role can write.)
--     Even WITH the flag, a non-draft proposal is read-only, client_id / created_by / id never change, and a DELETE of an applied proposal
--     is refused (so a cascade from clients / profiles can never erase an applied proposal either: those FKs are RESTRICT anyway).
--   * rows BEFORE INSERT/UPDATE/DELETE: any write to the rows of an applied or discarded proposal is refused, except that a CASCADE delete
--     (pg_trigger_depth() > 1) from a detachment / employee delete removes rows of a draft or discarded proposal, and a delete that
--     cascades from the proposal's own delete finds no parent and passes. A cascade that would delete rows of an APPLIED proposal is
--     refused, which blocks the detachment / employee delete (acceptable: detachments are terminated, not deleted,
--     lib/detachments/delete-guard.ts:63; the apply records PR C adds carry plain uuids and keep the durable history without FKs).
--   * BEFORE TRUNCATE (statement) on both tables here, raising unconditionally, so the row guards cannot be bypassed by TRUNCATE.
--     NOTE: PR C's apply-records and apply-group-state tables do not exist yet; C's migration attaches the same TRUNCATE guard to them.
-- ON DELETE: proposals -> clients / profiles RESTRICT; rows -> proposals / detachments / employees CASCADE (a deleted employee must not be
-- blocked by a draft), with the guard exemption above for draft/discarded and the refusal for applied.
--
-- LOCK PROTOCOL (single reference: plan "Lock protocol"; Apply and restore are PR C). Order everywhere: (1) advisory lock
-- hashtext('store_group_renumber') -> (2) proposal row FOR UPDATE -> (3) employees FOR SHARE NOWAIT by id -> (4) detachments FOR NO KEY
-- UPDATE / mcdo_stores FOR SHARE by id -> (5) detachment_supervisors FOR UPDATE by id. The draft-row functions in THIS migration take
-- ONLY step 2, never the advisory lock, and read everything else without locks, so they cannot join a cycle and simply wait for Apply.
-- Grep of the write paths of employees / detachments / detachment_supervisors / mcdo_stores for other statement-level locks (done for
-- B1 on the replayed schema, pg_trigger x pg_proc, plus the migrations that define them) found:
--   a. 'store_group_renumber' advisory lock, EXCLUSIVE, BEFORE STATEMENT: store_groups_lock_first() on detachment_supervisors
--      (INSERT/UPDATE/DELETE), detachments (INSERT/DELETE/UPDATE OF store_group, status, client_id, sa_name_raw) and employees
--      (UPDATE OF employee_type); it locks only while some client has gapless_store_groups. Also taken first by renumber_store_groups,
--      move_store_group_branch / reassign / set_store_group_name / reliever (20261005120000), set_detachment_status and the termination
--      RPCs (20261007140000, 20261012120000), reclassify_employee (20261112100000). All take advisory FIRST, then rows.
--   b. 'option_list' advisory lock, SHARED, BEFORE STATEMENT on every employees and detachments write (_option_list_stmt_lock): shared
--      with itself, it conflicts only with the exclusive option-list maintenance path; no writer in this feature takes it exclusive.
--   c. dmc-placeholder key: pg_try_advisory_xact_lock in a BEFORE ROW trigger on employees (_employees_placeholder_keys); a TRY lock,
--      it never waits, so it cannot take part in a cycle.
--   d. Status writers: UPDATE employees SET status locks the employee row, then trg_clear_supervisor_assignment_on_permanent_out
--      (AFTER ROW) deletes the employee's supervisor rows, whose BEFORE STATEMENT trigger takes the advisory lock (row -> advisory).
--      employee_type writers go advisory -> row. These are the two opposing directions that made Apply take advisory first and the
--      employee rows NOWAIT (plan Fable P1-1).
--   e. Sub-detachment trigger detachments_pool_integrity locks the PARENT detachment row FOR UPDATE on a sub-detachment write.
--   f. LOCK TABLE ... EXCLUSIVE appears only in the one-off store-group activation function (20261006170100) and a DQ claim migration;
--      neither is on an assignment write path.
--   g. FK checks of the rows table take FOR KEY SHARE on the parent proposal / detachment / employee. That conflicts only with
--      FOR UPDATE / DELETE of the parent (set_detachment_status locks detachments FOR UPDATE); those writers hold advisory + the
--      detachment row and never wait on anything a draft-row function holds, so they can delay a set_row but not deadlock with it.
-- Nothing else takes a lock on these tables' write paths beyond ordinary row locks. PR C re-verifies this graph in both start orders.
--
-- PLACEHOLDER HISTORY: proposed_employee_id is an FK into employees; lib/dmc/placeholder-history-inventory.json lists it as skipped
-- ("planning-draft"). created_by / applied_by point at profiles, not employees. Hard delete of drafts is not exposed (discard = status).
--
-- ROLLBACK: DROP FUNCTION the nine sa_territory_* functions below; DROP TABLE public.sa_territory_proposal_rows, then
-- public.sa_territory_proposals (and PR C's tables first if they exist); DROP FUNCTION the three guard functions.

-- ===== tables ============================================================================================================
CREATE TABLE IF NOT EXISTS public.sa_territory_proposals (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id    uuid NOT NULL REFERENCES public.clients (id) ON DELETE RESTRICT,
  name         text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  note         text CHECK (note IS NULL OR char_length(note) <= 2000),
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'applied', 'discarded')),
  created_by   uuid NOT NULL REFERENCES public.profiles (id) ON DELETE RESTRICT,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  applied_by   uuid REFERENCES public.profiles (id) ON DELETE RESTRICT,
  applied_at   timestamptz,
  apply_result jsonb,
  CHECK ((status = 'applied') = (applied_at IS NOT NULL AND applied_by IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS sa_territory_proposals_name_uq
  ON public.sa_territory_proposals (client_id, lower(btrim(name))) WHERE status = 'draft';
CREATE INDEX IF NOT EXISTS sa_territory_proposals_created_by_idx ON public.sa_territory_proposals (created_by);
CREATE INDEX IF NOT EXISTS sa_territory_proposals_applied_by_idx ON public.sa_territory_proposals (applied_by) WHERE applied_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.sa_territory_proposal_rows (
  proposal_id          uuid NOT NULL REFERENCES public.sa_territory_proposals (id) ON DELETE CASCADE,
  detachment_id        uuid NOT NULL REFERENCES public.detachments (id) ON DELETE CASCADE,
  proposed_employee_id uuid REFERENCES public.employees (id) ON DELETE CASCADE,
  proposed_sa_label    text CHECK (proposed_sa_label IS NULL OR char_length(btrim(proposed_sa_label)) BETWEEN 1 AND 80),
  base_employee_ids    uuid[] NOT NULL DEFAULT '{}',
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (proposal_id, detachment_id),
  CHECK (proposed_employee_id IS NOT NULL OR proposed_sa_label IS NOT NULL),
  CHECK (cardinality(base_employee_ids) <= 1)
);

CREATE INDEX IF NOT EXISTS sa_territory_proposal_rows_detachment_idx ON public.sa_territory_proposal_rows (detachment_id);
CREATE INDEX IF NOT EXISTS sa_territory_proposal_rows_employee_idx
  ON public.sa_territory_proposal_rows (proposed_employee_id) WHERE proposed_employee_id IS NOT NULL;

COMMENT ON TABLE public.sa_territory_proposals IS
  'SA territory map proposals (draft / applied / discarded). Read: active admin tier. Written only by the sa_territory_* SECURITY DEFINER functions (service_role); lifecycle columns are guarded by trigger.';
COMMENT ON TABLE public.sa_territory_proposal_rows IS
  'One proposed move per (proposal, store): an existing SA or a free-text label, plus the server-derived base state. Written only by the sa_territory_* functions.';

-- ===== RLS + grants ======================================================================================================
ALTER TABLE public.sa_territory_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_territory_proposal_rows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sa_territory_proposals: admin_tier_select" ON public.sa_territory_proposals;
CREATE POLICY "sa_territory_proposals: admin_tier_select" ON public.sa_territory_proposals
  AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT public.is_admin_tier()));

DROP POLICY IF EXISTS "sa_territory_proposal_rows: admin_tier_select" ON public.sa_territory_proposal_rows;
CREATE POLICY "sa_territory_proposal_rows: admin_tier_select" ON public.sa_territory_proposal_rows
  AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT public.is_admin_tier()));

REVOKE ALL ON public.sa_territory_proposals, public.sa_territory_proposal_rows FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sa_territory_proposals, public.sa_territory_proposal_rows TO authenticated, service_role;

-- ===== guard triggers ====================================================================================================
-- The flag is set by the sa_territory_* functions around a lifecycle write (and by PR C's sa_territory_apply for the applied stamp).
CREATE OR REPLACE FUNCTION public.sa_territory_proposals_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_flag boolean := coalesce(current_setting('app.sa_territory_fn', true), '') = '1';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT v_flag THEN
      RAISE EXCEPTION 'sa_territory_proposals rows are created only by sa_territory_create_proposal' USING ERRCODE = '42501';
    END IF;
    IF NEW.status <> 'draft' OR NEW.applied_by IS NOT NULL OR NEW.applied_at IS NOT NULL OR NEW.apply_result IS NOT NULL THEN
      RAISE EXCEPTION 'a new sa_territory_proposals row must be a draft' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'applied' THEN
      RAISE EXCEPTION 'an applied sa_territory_proposals row cannot be deleted' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'a % sa_territory_proposals row is read-only', OLD.status USING ERRCODE = '42501';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.client_id IS DISTINCT FROM OLD.client_id OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'sa_territory_proposals id, client_id and created_by never change' USING ERRCODE = '42501';
  END IF;
  IF NOT v_flag AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.applied_by IS DISTINCT FROM OLD.applied_by
                     OR NEW.applied_at IS DISTINCT FROM OLD.applied_at OR NEW.apply_result IS DISTINCT FROM OLD.apply_result) THEN
    RAISE EXCEPTION 'sa_territory_proposals lifecycle columns are written only by the sa_territory_* functions' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

-- DEFINER: reads the parent proposal's status regardless of the caller (a cascade can run as any role, and RLS hides proposals from
-- non-admins). Writes nothing.
CREATE OR REPLACE FUNCTION public.sa_territory_rows_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT p.status INTO v_status FROM public.sa_territory_proposals p WHERE p.id = OLD.proposal_id;
    IF NOT FOUND THEN
      RETURN OLD;                       -- the parent is already gone: cascade from a delete the proposal guard allowed
    END IF;
    IF v_status = 'applied' THEN
      RAISE EXCEPTION 'rows of an applied sa_territory_proposals row cannot be deleted' USING ERRCODE = '42501';
    END IF;
    IF v_status = 'discarded' AND pg_trigger_depth() < 2 THEN
      RAISE EXCEPTION 'rows of a discarded sa_territory_proposals row are read-only (only a cascade may remove them)' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.proposal_id IS DISTINCT FROM OLD.proposal_id THEN
    RAISE EXCEPTION 'a sa_territory_proposal_rows row never moves between proposals' USING ERRCODE = '42501';
  END IF;
  SELECT p.status INTO v_status FROM public.sa_territory_proposals p WHERE p.id = NEW.proposal_id;
  IF FOUND AND v_status <> 'draft' THEN
    RAISE EXCEPTION 'rows of a % sa_territory_proposals row are read-only', v_status USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION public.sa_territory_truncate_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION '% cannot be truncated (SA territory proposals are guarded; the row guards would be bypassed)', TG_TABLE_NAME USING ERRCODE = '42501';
END
$fn$;

REVOKE ALL ON FUNCTION public.sa_territory_proposals_guard(), public.sa_territory_rows_guard(), public.sa_territory_truncate_guard()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sa_territory_proposals_guard_row ON public.sa_territory_proposals;
CREATE TRIGGER sa_territory_proposals_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON public.sa_territory_proposals
  FOR EACH ROW EXECUTE FUNCTION public.sa_territory_proposals_guard();
DROP TRIGGER IF EXISTS sa_territory_proposals_guard_truncate ON public.sa_territory_proposals;
CREATE TRIGGER sa_territory_proposals_guard_truncate
  BEFORE TRUNCATE ON public.sa_territory_proposals
  FOR EACH STATEMENT EXECUTE FUNCTION public.sa_territory_truncate_guard();

DROP TRIGGER IF EXISTS sa_territory_proposal_rows_guard_row ON public.sa_territory_proposal_rows;
CREATE TRIGGER sa_territory_proposal_rows_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON public.sa_territory_proposal_rows
  FOR EACH ROW EXECUTE FUNCTION public.sa_territory_rows_guard();
DROP TRIGGER IF EXISTS sa_territory_proposal_rows_guard_truncate ON public.sa_territory_proposal_rows;
CREATE TRIGGER sa_territory_proposal_rows_guard_truncate
  BEFORE TRUNCATE ON public.sa_territory_proposal_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.sa_territory_truncate_guard();

-- ===== internal helpers (service_role only; not part of the API) =========================================================
-- The employee statuses that can no longer take an assignment: SQL mirror of EMPLOYEE_INACTIVE_STATUSES (lib/employee-statuses.ts).
CREATE OR REPLACE FUNCTION public.sa_territory_inactive_statuses()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public, pg_temp
AS $fn$
  SELECT ARRAY['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']::text[]
$fn$;

-- p_actor must be an active admin-tier profile. Called first by every mutation function.
CREATE OR REPLACE FUNCTION public.sa_territory_require_actor(p_actor uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_roles  text[];
  v_status text;
BEGIN
  SELECT p.roles, p.status INTO v_roles, v_status FROM public.profiles p WHERE p.id = p_actor;
  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR NOT public.has_admin_tier_role(v_roles) THEN
    RAISE EXCEPTION 'sa_territory: actor is not an active admin-tier user' USING ERRCODE = '42501';
  END IF;
END
$fn$;

-- The store half of validation: eligible (decision 7) and clean (decision 5). problem NULL = fine, base_ids = the clean state.
CREATE OR REPLACE FUNCTION public.sa_territory_store_state(p_client_id uuid, p_detachment_id uuid, OUT problem text, OUT base_ids uuid[])
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_sa_ids uuid[];
  v_types  text[];
  v_other  int;
BEGIN
  base_ids := '{}';
  SELECT d.status INTO v_status FROM public.detachments d WHERE d.id = p_detachment_id;
  IF NOT FOUND THEN
    problem := 'store_not_eligible';
    RETURN;
  END IF;
  IF v_status = 'terminated' THEN
    problem := 'terminated_store';
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sa_territory_eligible_stores(p_client_id) s WHERE s.detachment_id = p_detachment_id) THEN
    problem := 'store_not_eligible';
    RETURN;
  END IF;

  SELECT coalesce(array_agg(ds.employee_id ORDER BY ds.employee_id), '{}'), coalesce(array_agg(e.employee_type), '{}')
    INTO v_sa_ids, v_types
    FROM public.detachment_supervisors ds
    LEFT JOIN public.employees e ON e.id = ds.employee_id
   WHERE ds.detachment_id = p_detachment_id AND ds.position = 'Security Assistant';
  SELECT count(*) INTO v_other
    FROM public.detachment_supervisors ds
    JOIN public.employees e ON e.id = ds.employee_id
   WHERE ds.detachment_id = p_detachment_id AND ds.position IS DISTINCT FROM 'Security Assistant' AND e.employee_type = 'sa';

  IF v_other > 0 OR cardinality(v_sa_ids) > 1 OR (cardinality(v_sa_ids) = 1 AND v_types[1] IS DISTINCT FROM 'sa') THEN
    problem := 'needs_review';
    RETURN;
  END IF;
  base_ids := v_sa_ids;
END
$fn$;

-- The whole row validation used by set_row and import_rows. problem NULL = the row may be written with base_ids.
CREATE OR REPLACE FUNCTION public.sa_territory_check_row(
  p_client_id uuid, p_detachment_id uuid, p_employee_id uuid, p_label text, OUT problem text, OUT base_ids uuid[])
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_type   text;
  v_estat  text;
BEGIN
  base_ids := '{}';
  IF p_employee_id IS NULL AND p_label IS NULL THEN
    problem := 'missing_target';
    RETURN;
  END IF;
  IF p_employee_id IS NOT NULL AND p_label IS NOT NULL THEN
    problem := 'ambiguous_target';
    RETURN;
  END IF;
  IF p_label IS NOT NULL AND char_length(btrim(p_label)) NOT BETWEEN 1 AND 80 THEN
    problem := 'invalid_label';
    RETURN;
  END IF;

  SELECT s.problem, s.base_ids INTO problem, base_ids FROM public.sa_territory_store_state(p_client_id, p_detachment_id) s;
  IF problem IS NOT NULL THEN
    RETURN;
  END IF;

  IF p_employee_id IS NOT NULL THEN
    SELECT e.employee_type, e.status INTO v_type, v_estat FROM public.employees e WHERE e.id = p_employee_id;
    IF NOT FOUND THEN
      problem := 'target_not_found';
    ELSIF v_type IS DISTINCT FROM 'sa' THEN
      problem := 'target_not_sa';
    ELSIF coalesce(v_estat, '') = ANY (public.sa_territory_inactive_statuses()) THEN
      problem := 'inactive_target';
    END IF;
  END IF;
END
$fn$;

REVOKE ALL ON FUNCTION public.sa_territory_inactive_statuses(), public.sa_territory_require_actor(uuid),
  public.sa_territory_store_state(uuid, uuid), public.sa_territory_check_row(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_territory_inactive_statuses(), public.sa_territory_require_actor(uuid),
  public.sa_territory_store_state(uuid, uuid), public.sa_territory_check_row(uuid, uuid, uuid, text) TO service_role;

-- ===== the seven mutation functions (SECURITY DEFINER, service_role only) ================================================
CREATE OR REPLACE FUNCTION public.sa_territory_create_proposal(p_actor uuid, p_client_id uuid, p_name text, p_note text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_id   uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
BEGIN
  PERFORM public.sa_territory_require_actor(p_actor);
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'sa_territory: invalid_name' USING ERRCODE = '22023';
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 2000 THEN
    RAISE EXCEPTION 'sa_territory: invalid_note' USING ERRCODE = '22023';
  END IF;
  IF p_client_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.clients c WHERE c.id = p_client_id) THEN
    RAISE EXCEPTION 'sa_territory: unknown_client' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('app.sa_territory_fn', '1', true);
  BEGIN
    INSERT INTO public.sa_territory_proposals (client_id, name, note, created_by)
    VALUES (p_client_id, v_name, v_note, p_actor)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    PERFORM set_config('app.sa_territory_fn', '', true);
    RAISE EXCEPTION 'sa_territory: duplicate_name' USING ERRCODE = '23505';
  END;
  PERFORM set_config('app.sa_territory_fn', '', true);
  RETURN v_id;
END
$fn$;

CREATE OR REPLACE FUNCTION public.sa_territory_rename_proposal(p_actor uuid, p_proposal_id uuid, p_name text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_name   text := btrim(coalesce(p_name, ''));
BEGIN
  PERFORM public.sa_territory_require_actor(p_actor);
  SELECT p.status INTO v_status FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_draft' USING ERRCODE = '55000';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'sa_territory: invalid_name' USING ERRCODE = '22023';
  END IF;
  BEGIN
    UPDATE public.sa_territory_proposals SET name = v_name, updated_at = now() WHERE id = p_proposal_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'sa_territory: duplicate_name' USING ERRCODE = '23505';
  END;
END
$fn$;

-- Never validates the store: a proposal with ineligible rows can always be discarded. Idempotent for an already discarded proposal.
CREATE OR REPLACE FUNCTION public.sa_territory_discard_proposal(p_actor uuid, p_proposal_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_status text;
BEGIN
  PERFORM public.sa_territory_require_actor(p_actor);
  SELECT p.status INTO v_status FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status = 'discarded' THEN
    RETURN;
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_draft' USING ERRCODE = '55000';
  END IF;
  PERFORM set_config('app.sa_territory_fn', '1', true);
  UPDATE public.sa_territory_proposals SET status = 'discarded', updated_at = now() WHERE id = p_proposal_id;
  PERFORM set_config('app.sa_territory_fn', '', true);
END
$fn$;

-- Writes (or replaces) the move for one store. base_employee_ids is derived here from the store's clean state, never from the caller.
CREATE OR REPLACE FUNCTION public.sa_territory_set_row(
  p_actor uuid, p_proposal_id uuid, p_detachment_id uuid, p_employee_id uuid, p_label text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_client  uuid;
  v_status  text;
  v_problem text;
  v_base    uuid[];
  v_label   text := nullif(btrim(coalesce(p_label, '')), '');
BEGIN
  PERFORM public.sa_territory_require_actor(p_actor);
  SELECT p.client_id, p.status INTO v_client, v_status FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_draft' USING ERRCODE = '55000';
  END IF;

  SELECT c.problem, c.base_ids INTO v_problem, v_base FROM public.sa_territory_check_row(v_client, p_detachment_id, p_employee_id, v_label) c;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'sa_territory: %', v_problem USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sa_territory_proposal_rows (proposal_id, detachment_id, proposed_employee_id, proposed_sa_label, base_employee_ids)
  VALUES (p_proposal_id, p_detachment_id, p_employee_id, v_label, v_base)
  ON CONFLICT (proposal_id, detachment_id) DO UPDATE
     SET proposed_employee_id = EXCLUDED.proposed_employee_id,
         proposed_sa_label    = EXCLUDED.proposed_sa_label,
         base_employee_ids    = EXCLUDED.base_employee_ids,
         updated_at           = now();
  UPDATE public.sa_territory_proposals SET updated_at = now() WHERE id = p_proposal_id;

  RETURN jsonb_build_object('detachment_id', p_detachment_id, 'proposed_employee_id', p_employee_id,
                            'proposed_sa_label', v_label, 'base_employee_ids', to_jsonb(v_base));
END
$fn$;

-- Never validates the store: removes whatever rows exist for the given stores. Returns how many were removed.
CREATE OR REPLACE FUNCTION public.sa_territory_clear_rows(p_actor uuid, p_proposal_id uuid, p_detachment_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_n      integer;
BEGIN
  PERFORM public.sa_territory_require_actor(p_actor);
  SELECT p.status INTO v_status FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_draft' USING ERRCODE = '55000';
  END IF;
  DELETE FROM public.sa_territory_proposal_rows r
   WHERE r.proposal_id = p_proposal_id AND r.detachment_id = ANY (coalesce(p_detachment_ids, '{}'::uuid[]));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n > 0 THEN
    UPDATE public.sa_territory_proposals SET updated_at = now() WHERE id = p_proposal_id;
  END IF;
  RETURN v_n;
END
$fn$;

-- Refreshes the base of every stale row (the store's current clean state differs from the stored base). Rows whose store is no longer
-- eligible, or is now "needs review", are FLAGGED in the result and left as they are; this never raises on a row.
CREATE OR REPLACE FUNCTION public.sa_territory_rebase_rows(p_actor uuid, p_proposal_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_client      uuid;
  v_status      text;
  r             record;
  s             record;
  v_rebased     integer := 0;
  v_ineligible  uuid[] := '{}';
  v_review      uuid[] := '{}';
BEGIN
  PERFORM public.sa_territory_require_actor(p_actor);
  SELECT p.client_id, p.status INTO v_client, v_status FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_draft' USING ERRCODE = '55000';
  END IF;

  FOR r IN SELECT pr.detachment_id, pr.base_employee_ids FROM public.sa_territory_proposal_rows pr
            WHERE pr.proposal_id = p_proposal_id ORDER BY pr.detachment_id
  LOOP
    SELECT st.problem, st.base_ids INTO s FROM public.sa_territory_store_state(v_client, r.detachment_id) st;
    IF s.problem = 'needs_review' THEN
      v_review := v_review || r.detachment_id;
    ELSIF s.problem IS NOT NULL THEN
      v_ineligible := v_ineligible || r.detachment_id;
    ELSIF s.base_ids IS DISTINCT FROM r.base_employee_ids THEN
      UPDATE public.sa_territory_proposal_rows SET base_employee_ids = s.base_ids, updated_at = now()
       WHERE proposal_id = p_proposal_id AND detachment_id = r.detachment_id;
      v_rebased := v_rebased + 1;
    END IF;
  END LOOP;
  IF v_rebased > 0 THEN
    UPDATE public.sa_territory_proposals SET updated_at = now() WHERE id = p_proposal_id;
  END IF;
  RETURN jsonb_build_object('rebased', v_rebased, 'ineligible', to_jsonb(v_ineligible), 'needs_review', to_jsonb(v_review));
END
$fn$;

-- Batch set_row for the import: p_rows = [{"detachment_id": uuid, "employee_id": uuid|null, "label": text|null}, ...] (at most 1000).
-- All-or-nothing: if any row is refused nothing is written and the exception lists every refusal in its DETAIL.
CREATE OR REPLACE FUNCTION public.sa_territory_import_rows(p_actor uuid, p_proposal_id uuid, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_client   uuid;
  v_status   text;
  v_el       jsonb;
  v_idx      integer := 0;
  v_det      uuid;
  v_emp      uuid;
  v_label    text;
  v_problem  text;
  v_base     uuid[];
  v_seen     uuid[] := '{}';
  v_refused  jsonb := '[]'::jsonb;
  v_n        integer := 0;
BEGIN
  PERFORM public.sa_territory_require_actor(p_actor);
  SELECT p.client_id, p.status INTO v_client, v_status FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'sa_territory: proposal_not_draft' USING ERRCODE = '55000';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'sa_territory: invalid_rows' USING ERRCODE = '22023';
  END IF;

  FOR v_el IN SELECT e.value FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS e(value, ord) ORDER BY e.ord
  LOOP
    v_idx := v_idx + 1;
    v_det := NULL; v_emp := NULL; v_label := NULL; v_problem := NULL;
    BEGIN
      IF jsonb_typeof(v_el) <> 'object' THEN
        v_problem := 'invalid_rows';
      ELSE
        v_det   := (v_el ->> 'detachment_id')::uuid;
        v_emp   := (v_el ->> 'employee_id')::uuid;
        v_label := nullif(btrim(coalesce(v_el ->> 'label', '')), '');
        IF v_det IS NULL THEN
          v_problem := 'invalid_rows';
        ELSIF v_det = ANY (v_seen) THEN
          v_problem := 'duplicate_store';
        END IF;
      END IF;
    EXCEPTION WHEN invalid_text_representation THEN
      v_problem := 'invalid_rows';
    END;

    IF v_problem IS NULL THEN
      v_seen := v_seen || v_det;
      SELECT c.problem, c.base_ids INTO v_problem, v_base FROM public.sa_territory_check_row(v_client, v_det, v_emp, v_label) c;
    END IF;

    IF v_problem IS NOT NULL THEN
      v_refused := v_refused || jsonb_build_object('index', v_idx - 1, 'detachment_id', v_det, 'problem', v_problem);
    ELSE
      INSERT INTO public.sa_territory_proposal_rows (proposal_id, detachment_id, proposed_employee_id, proposed_sa_label, base_employee_ids)
      VALUES (p_proposal_id, v_det, v_emp, v_label, v_base)
      ON CONFLICT (proposal_id, detachment_id) DO UPDATE
         SET proposed_employee_id = EXCLUDED.proposed_employee_id,
             proposed_sa_label    = EXCLUDED.proposed_sa_label,
             base_employee_ids    = EXCLUDED.base_employee_ids,
             updated_at           = now();
      v_n := v_n + 1;
    END IF;
  END LOOP;

  IF jsonb_array_length(v_refused) > 0 THEN
    RAISE EXCEPTION 'sa_territory: import_rejected' USING ERRCODE = '22023', DETAIL = v_refused::text;
  END IF;
  UPDATE public.sa_territory_proposals SET updated_at = now() WHERE id = p_proposal_id;
  RETURN jsonb_build_object('upserted', v_n);
END
$fn$;

COMMENT ON FUNCTION public.sa_territory_create_proposal(uuid, uuid, text, text) IS
  'Creates a draft proposal; created_by = p_actor (re-verified active admin tier). SECURITY DEFINER, service_role only.';
COMMENT ON FUNCTION public.sa_territory_set_row(uuid, uuid, uuid, uuid, text) IS
  'Writes one move (existing SA or free-text label) after validating eligibility, clean state and target; base_employee_ids derived server-side. SECURITY DEFINER, service_role only.';
COMMENT ON FUNCTION public.sa_territory_import_rows(uuid, uuid, jsonb) IS
  'All-or-nothing batch of set_row (max 1000 rows); a refusal lists every bad row in DETAIL. SECURITY DEFINER, service_role only.';
COMMENT ON FUNCTION public.sa_territory_clear_rows(uuid, uuid, uuid[]) IS
  'Removes the rows of the given stores from a draft; never validates the store. SECURITY DEFINER, service_role only.';
COMMENT ON FUNCTION public.sa_territory_rebase_rows(uuid, uuid) IS
  'Refreshes stale bases; flags (never raises on) ineligible / needs-review stores. SECURITY DEFINER, service_role only.';
COMMENT ON FUNCTION public.sa_territory_discard_proposal(uuid, uuid) IS
  'draft -> discarded; never validates rows. SECURITY DEFINER, service_role only.';
COMMENT ON FUNCTION public.sa_territory_rename_proposal(uuid, uuid, text) IS
  'Renames a draft; never validates rows. SECURITY DEFINER, service_role only.';

REVOKE ALL ON FUNCTION
  public.sa_territory_create_proposal(uuid, uuid, text, text),
  public.sa_territory_rename_proposal(uuid, uuid, text),
  public.sa_territory_discard_proposal(uuid, uuid),
  public.sa_territory_set_row(uuid, uuid, uuid, uuid, text),
  public.sa_territory_clear_rows(uuid, uuid, uuid[]),
  public.sa_territory_rebase_rows(uuid, uuid),
  public.sa_territory_import_rows(uuid, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.sa_territory_create_proposal(uuid, uuid, text, text),
  public.sa_territory_rename_proposal(uuid, uuid, text),
  public.sa_territory_discard_proposal(uuid, uuid),
  public.sa_territory_set_row(uuid, uuid, uuid, uuid, text),
  public.sa_territory_clear_rows(uuid, uuid, uuid[]),
  public.sa_territory_rebase_rows(uuid, uuid),
  public.sa_territory_import_rows(uuid, uuid, jsonb)
  TO service_role;

-- Postcondition (catalog only, replay-safe): problems accumulate, one raise.
DO $verify_sa_territory_proposals$
DECLARE
  problems text[] := ARRAY[]::text[];
  f text;
  v_cfg text[];
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.sa_territory_create_proposal(uuid,uuid,text,text)', 'public.sa_territory_rename_proposal(uuid,uuid,text)',
    'public.sa_territory_discard_proposal(uuid,uuid)', 'public.sa_territory_set_row(uuid,uuid,uuid,uuid,text)',
    'public.sa_territory_clear_rows(uuid,uuid,uuid[])', 'public.sa_territory_rebase_rows(uuid,uuid)',
    'public.sa_territory_import_rows(uuid,uuid,jsonb)']
  LOOP
    SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = f::regprocedure;
    IF v_cfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%') THEN
      problems := problems || (f || ' has no pinned search_path')::text;
    END IF;
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = f::regprocedure) THEN problems := problems || (f || ' is not SECURITY DEFINER')::text; END IF;
    IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' executable by anon')::text; END IF;
    IF has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' executable by authenticated')::text; END IF;
    IF NOT has_function_privilege('service_role', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' not executable by service_role')::text; END IF;
  END LOOP;
  FOREACH f IN ARRAY ARRAY['public.sa_territory_proposals', 'public.sa_territory_proposal_rows']
  LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = f::regclass) THEN problems := problems || (f || ' has RLS off')::text; END IF;
    IF has_table_privilege('anon', f::regclass, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') THEN problems := problems || (f || ' open to anon')::text; END IF;
    IF has_table_privilege('authenticated', f::regclass, 'INSERT, UPDATE, DELETE, TRUNCATE')
       OR has_table_privilege('service_role', f::regclass, 'INSERT, UPDATE, DELETE, TRUNCATE') THEN
      problems := problems || (f || ' has a write grant')::text;
    END IF;
    IF NOT has_table_privilege('authenticated', f::regclass, 'SELECT') OR NOT has_table_privilege('service_role', f::regclass, 'SELECT') THEN
      problems := problems || (f || ' is not readable by authenticated and service_role')::text;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'sa_territory_%guard%'
        AND tgrelid IN ('public.sa_territory_proposals'::regclass, 'public.sa_territory_proposal_rows'::regclass)) <> 4 THEN
    problems := problems || 'expected four sa_territory guard triggers (row + truncate on each table)'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_territory_proposals postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_sa_territory_proposals$;
