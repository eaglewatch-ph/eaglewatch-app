-- SA territory map, PR C (apply + recovery records): docs/superpowers/plans/2026-11-11-sa-territory-map.md ("Schema -> PR C",
-- "Lock protocol", tasks C1/C2/C3/C6, Codex R1/R2 and Fable resolutions). Builds on PR A (20261111200000_sa_territory_read.sql:
-- sa_territory_eligible_stores) and PR B (20261117100000_sa_territory_proposals.sql: the proposal tables, the guard triggers and the
-- helpers sa_territory_require_actor / sa_territory_store_state / sa_territory_inactive_statuses / sa_territory_truncate_guard).
--
-- WHAT. One new service_role-only function, sa_territory_apply, that turns a DRAFT proposal into real assignments in ONE transaction,
-- all-or-nothing, plus two insert-only record tables that make the change recoverable:
--   sa_territory_apply_records      one row per store changed: the FULL detachment_supervisors rows before and after (id, detachment_id,
--       employee_id, position, shift, promotion_order_label, created_at; '[]' for an empty set), the store name / code and the
--       before / after employee names. Plain uuids, NO foreign keys (precedent: store_group_renumber_log.detachment_id,
--       20261005120000:64): a deleted store or employee never blocks or erases the record.
--   sa_territory_apply_group_state  one row per applied proposal: the store-group state the deferred renumbering can change, captured
--       BEFORE the first write and again after the in-transaction flush (groups_before / groups_after), plus the renumber run ids
--       written by this apply. Also no FKs.
-- Both are readable by an active admin tier only, have no write grant for any session role, and are immutable by trigger (INSERT only
-- through sa_territory_apply, UPDATE / DELETE / TRUNCATE refused for everybody; owner maintenance disables a trigger explicitly).
-- Nothing here writes sa_store_assignments (invariant #11): the existing mirror trigger keeps it equal to the position-SA set.
--
-- CONTRACT (the server action in app/dashboard/reports/securityassistant/mcdonalds/territories/apply-actions.ts is built against it).
--   sa_territory_apply(p_actor uuid, p_proposal_id uuid, p_dry_run boolean default true, p_expected_diff_hash text default null) -> jsonb
--   An invalid actor (missing / not active / not admin tier) RAISES 42501 'sa_territory: actor is not an active admin-tier user', exactly
--   like B's functions, before any lock is taken. Everything else is a returned jsonb:
--     not_found     {"ok":false,"reason":"not_found"}                       unknown proposal id
--     discarded     {"ok":false,"reason":"discarded"}
--     already       {"ok":true,"status":"already_applied","result":{...the stored apply_result}}   no writes, any p_dry_run / hash
--     busy          {"ok":false,"reason":"busy"}                            55P03 / 40P01 anywhere in the lock phase, or the SA set moved
--     refused       {"ok":false,"reason":"refused","refusals":[{detachment_id,store_name,store_code,code[,current_employee_ids,
--                    base_employee_ids]}]}  code in store_not_eligible | terminated_store | inactive_target | unresolved | needs_review |
--                    conflict (the two id lists only on a conflict); ANY refusal writes nothing
--     dry run       {"ok":true,"dry_run":true,"diff_hash":"<md5>","changes":[...],"already_in_place":[...]}   ordered by detachment_id
--     diff_changed  {"ok":false,"reason":"diff_changed","diff_hash":"<new>"}  a real run whose p_expected_diff_hash is not the current one
--     applied       {"ok":true,"dry_run":false,"status":"applied","result":{"stores_changed":n,"stores_already_in_place":n,"diff_hash":"<md5>"}}
--                    (a real run with nothing to change still marks the proposal applied, stores_changed 0)
--   diff_hash = md5 of the canonical json [{d, f, t}...] (store, from-employee, to-employee) of the CHANGES ordered by detachment id.
--
-- ONE DIFF. sa_territory_apply_plan(proposal) is the single place that classifies every proposal row; the dry run, the hash and the real
-- run all read it, so they cannot drift. Per row, one outcome, first match wins: terminated_store, store_not_eligible (client / status /
-- closed_at, decision 7), unresolved (label-only row), inactive_target (target missing, not employee_type 'sa', or in the inactive status
-- set), needs_review (decision 5: not a clean store), in place (current = proposed: skipped, not an error), conflict (current <> the base
-- the row was written against: per-store compare-and-set), else a change. sa_territory_store_state (B) supplies eligibility + clean state.
--
-- WHAT A CHANGE DOES (decision 5 / 10): per store, by POSITION only ('Security Assistant'): the old SA-position row is deleted FIRST (the
-- SA-uniqueness trigger counts employee_type 'sa' rows), then the new row is inserted with position 'Security Assistant' and the shift
-- and promotion_order_label INHERITED from the replaced row (NULL for an empty store). DC / ADC / SIC rows are never touched. Then
-- renumber_store_groups(client, 'rpc:territory_apply') is called once inside the transaction (it returns 0 for a client without
-- gapless_store_groups; its actor column is auth.uid() = NULL under service_role), which also cleans the dirty set, so the deferred
-- store_groups_zz_commit_* flush at COMMIT finds nothing to do. The proposal is stamped applied with the transaction-local flag
-- app.sa_territory_fn = '1' that B's guard triggers require (same flag, set and cleared around each write).
--
-- LOCK GRAPH (single reference: plan "Lock protocol"). ONE order, in this function and in the restore runbook:
--   (0) actor check (plain reads, no lock)  ->  lock_timeout 5s
--   (1) pg_advisory_xact_lock(hashtext('store_group_renumber')), then pg_advisory_xact_lock(hashtext('sa_territory_write'))
--                                                                          blocking, bounded by lock_timeout
--   (2) the proposal row FOR UPDATE                                        blocking; draft-row edits (B) take ONLY this lock
--   (3) employees (source + target SAs) FOR SHARE NOWAIT, ordered by id    never waits: a held row => 55P03 => busy
--   (4) detachments of the proposal's stores FOR NO KEY UPDATE, mcdo_stores FOR SHARE, both ordered by id
--   (5) detachment_supervisors rows of those stores FOR UPDATE, ordered by id
--   then the source/target SA set is read again; if it moved, busy. 55P03 and 40P01 anywhere map to {"ok":false,"reason":"busy"}.
-- Re-grep of the statement-level locks on the write paths (catalog: pg_trigger x pg_proc on employees, detachments,
-- detachment_supervisors, mcdo_stores, profiles; and every public function that calls pg_advisory_xact_lock / LOCK TABLE), re-done for C1:
--   a. 'store_group_renumber' EXCLUSIVE advisory, BEFORE STATEMENT: store_groups_lock_first() on detachment_supervisors (I/U/D), on
--      detachments (INSERT, DELETE, UPDATE OF store_group, status, client_id, sa_name_raw) and on employees (UPDATE OF employee_type);
--      it locks only while some client has gapless_store_groups, so this migration adds zz_sa_territory_write_lock (BEFORE I/U/D STATEMENT
--      on detachment_supervisors, unconditional) on a second key, 'sa_territory_write', taken right AFTER the store-group lock (the trigger name
--      sorts after store_groups_lock_sup, and Apply takes the two in that order too): an SA insert and Apply on an empty store serialise
--      whatever the flag says (Codex R1-B1). Also first in renumber_store_groups, move_store_group_branch /
--      reassign_store_group_branch / set_store_group_name / set_store_group_reliever, set_detachment_status, undo_detachment_status_batch,
--      save_detachment_lifecycle, auto_close_ended_detachment, reclassify_employee. All take advisory FIRST, then rows: consistent with (1).
--   b. 'option_list' SHARED advisory (_option_list_stmt_lock) on employees / detachments writes of city / religion / uniform_type: shared
--      with itself, exclusive only for option-list maintenance, which no assignment path calls.
--   c. dmc placeholder key: pg_try_advisory_xact_lock in a BEFORE ROW employees trigger: a TRY lock, never waits.
--   d. set_client_head_sas takes hashtextextended('sa_client_heads:'||client): another key, writes the head-SA table, not
--      detachment_supervisors, and takes nothing on this graph while holding it.
--   e. Status writers: UPDATE employees SET status locks the employee row, then the AFTER ROW trigger
--      trg_clear_supervisor_assignment_on_permanent_out deletes the person's supervisor rows, whose statement trigger asks for the advisory
--      lock: row -> advisory. employee_type writers (employees/actions.ts:406-410, lib/employees/reclassify.ts, reclassify_employee) go
--      advisory -> row. These two opposite directions are why Apply takes the advisory lock first and the employee rows NOWAIT (Fable P1-1):
--      a status writer that holds the row makes Apply return busy; Apply never waits for a row a writer holds, so no cycle can form.
--   f. FK checks of ordinary assignment inserts take FOR KEY SHARE on the detachment / employee; Apply's FOR SHARE (employees) and FOR NO
--      KEY UPDATE (detachments) do not conflict with KEY SHARE, so those inserts are not blocked by the lock phase.
--   g. The in-transaction renumber UPDATEs detachments.store_group for the whole client, taking row locks beyond Apply's set; they wait
--      under lock_timeout like everything else, and a timeout / deadlock rolls the whole apply back as busy. A transaction that holds a
--      detachment row WITHOUT the advisory lock and later asks for the advisory lock is the one pre-existing cycle shape (it exists for
--      the commit-time flush too); it ends in 40P01 / 55P03 for one side, never in a partial write.
--   h. LOCK TABLE appears only in the one-off store-group activation function and a DQ claim migration; neither is on this path.
--
-- RECOVERY. docs/runbooks/2026-11-21-sa-territory-restore.md + .sql (owner-authorized, dry-run first, same lock order). The apply records
-- are its source; do not drop them while an applied proposal might still need restoring (plan Rollout 4).
--
-- ERRORS. Standard SQLSTATEs only: 42501 actor / record-table guards. Nothing else is raised by sa_territory_apply itself; refusals are
-- returned values.
--
-- ROLLBACK (after the restore runbook has been used if the proposal was applied): DROP FUNCTION public.sa_territory_apply(uuid, uuid, boolean,
-- text), public.sa_territory_apply_plan(uuid), public.sa_territory_group_snapshot(uuid), public.sa_territory_records_guard(), public.sa_territory_write_lock() (after DROP TRIGGER
-- zz_sa_territory_write_lock ON public.detachment_supervisors); DROP TABLE
-- public.sa_territory_apply_group_state, public.sa_territory_apply_records.

-- ===== record tables =====================================================================================================
CREATE TABLE IF NOT EXISTS public.sa_territory_apply_records (
  proposal_id   uuid        NOT NULL,                 -- plain uuids, no FKs: the record outlives a deleted store / employee / profile
  detachment_id uuid        NOT NULL,
  store_name    text,
  store_code    text,
  before_rows   jsonb       NOT NULL,                 -- full detachment_supervisors rows (SA position) before; '[]' for an empty set
  after_rows    jsonb       NOT NULL,                 -- ... and after
  before_names  jsonb       NOT NULL DEFAULT '[]'::jsonb,   -- [{id, name}] of the employees in before_rows
  after_names   jsonb       NOT NULL DEFAULT '[]'::jsonb,
  applied_by    uuid        NOT NULL,
  applied_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (proposal_id, detachment_id),
  CHECK (jsonb_typeof(before_rows) = 'array' AND jsonb_typeof(after_rows) = 'array')
);

CREATE TABLE IF NOT EXISTS public.sa_territory_apply_group_state (
  proposal_id      uuid        PRIMARY KEY,
  client_id        uuid        NOT NULL,
  groups_before    jsonb       NOT NULL,              -- {gapless, branches:[{id,store_group}], names:[...], relievers:[...]}
  groups_after     jsonb       NOT NULL,
  renumber_run_ids jsonb       NOT NULL DEFAULT '[]'::jsonb,
  applied_by       uuid        NOT NULL,
  applied_at       timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.sa_territory_apply_records IS
  'Insert-only record of every store changed by sa_territory_apply: full before / after detachment_supervisors rows. Read: active admin tier. No FKs by design. Source for the restore runbook.';
COMMENT ON TABLE public.sa_territory_apply_group_state IS
  'Insert-only store-group state (numbers, names, relievers) before and after an apply, plus the renumber run ids. Read: active admin tier. No FKs by design.';

ALTER TABLE public.sa_territory_apply_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_territory_apply_group_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sa_territory_apply_records: admin_tier_select" ON public.sa_territory_apply_records;
CREATE POLICY "sa_territory_apply_records: admin_tier_select" ON public.sa_territory_apply_records
  AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT public.is_admin_tier()));

DROP POLICY IF EXISTS "sa_territory_apply_group_state: admin_tier_select" ON public.sa_territory_apply_group_state;
CREATE POLICY "sa_territory_apply_group_state: admin_tier_select" ON public.sa_territory_apply_group_state
  AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT public.is_admin_tier()));

-- Writes only through sa_territory_apply (SECURITY DEFINER); an intentional exception to "tables carry write policies" (h27/h29).
REVOKE ALL ON public.sa_territory_apply_records, public.sa_territory_apply_group_state FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sa_territory_apply_records, public.sa_territory_apply_group_state TO authenticated, service_role;

-- ===== guard triggers (immutable records) =================================================================================
-- INSERT needs the transaction-local flag sa_territory_apply sets (the same app.sa_territory_fn B uses); UPDATE / DELETE are refused for
-- every role; TRUNCATE is refused by B's statement guard so the row guard cannot be bypassed.
CREATE OR REPLACE FUNCTION public.sa_territory_records_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF coalesce(current_setting('app.sa_territory_fn', true), '') <> '1' THEN
      RAISE EXCEPTION '% rows are written only by sa_territory_apply', TG_TABLE_NAME USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% rows are immutable (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END
$fn$;

REVOKE ALL ON FUNCTION public.sa_territory_records_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS sa_territory_apply_records_guard_row ON public.sa_territory_apply_records;
CREATE TRIGGER sa_territory_apply_records_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON public.sa_territory_apply_records
  FOR EACH ROW EXECUTE FUNCTION public.sa_territory_records_guard();
DROP TRIGGER IF EXISTS sa_territory_apply_records_guard_truncate ON public.sa_territory_apply_records;
CREATE TRIGGER sa_territory_apply_records_guard_truncate
  BEFORE TRUNCATE ON public.sa_territory_apply_records
  FOR EACH STATEMENT EXECUTE FUNCTION public.sa_territory_truncate_guard();

DROP TRIGGER IF EXISTS sa_territory_apply_group_state_guard_row ON public.sa_territory_apply_group_state;
CREATE TRIGGER sa_territory_apply_group_state_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON public.sa_territory_apply_group_state
  FOR EACH ROW EXECUTE FUNCTION public.sa_territory_records_guard();
DROP TRIGGER IF EXISTS sa_territory_apply_group_state_guard_truncate ON public.sa_territory_apply_group_state;
CREATE TRIGGER sa_territory_apply_group_state_guard_truncate
  BEFORE TRUNCATE ON public.sa_territory_apply_group_state
  FOR EACH STATEMENT EXECUTE FUNCTION public.sa_territory_truncate_guard();

-- ===== internal helpers (service_role only; not part of the API) ==========================================================
-- The store-group state the renumbering can change, for one client: every detachment with a store_group (a superset of the eligible
-- stores: the renumber also clears terminated stores' groups), the client's group names and its reliever pointers.
CREATE OR REPLACE FUNCTION public.sa_territory_group_snapshot(p_client_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
  SELECT jsonb_build_object(
    'gapless',   coalesce((SELECT c.gapless_store_groups FROM public.clients c WHERE c.id = p_client_id), false),
    'branches',  coalesce((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'store_group', d.store_group) ORDER BY d.id)
                             FROM public.detachments d WHERE d.client_id = p_client_id AND d.store_group IS NOT NULL), '[]'::jsonb),
    'names',     coalesce((SELECT jsonb_agg(jsonb_build_object('store_group', n.store_group, 'name', n.name,
                                                               'updated_by', n.updated_by, 'updated_at', n.updated_at) ORDER BY n.store_group)
                             FROM public.store_group_names n WHERE n.client_id = p_client_id), '[]'::jsonb),
    'relievers', coalesce((SELECT jsonb_agg(jsonb_build_object('store_group', r.store_group, 'detachment_id', r.detachment_id,
                                                               'updated_by', r.updated_by, 'updated_at', r.updated_at) ORDER BY r.store_group)
                             FROM public.store_group_relievers r WHERE r.client_id = p_client_id), '[]'::jsonb))
$fn$;

-- The ONE diff: classifies every row of a proposal against the CURRENT state (see header). outcome = change | in_place | refused.
-- Reads only; the caller (sa_territory_apply) holds the locks.
CREATE OR REPLACE FUNCTION public.sa_territory_apply_plan(p_proposal_id uuid)
RETURNS TABLE (
  detachment_id    uuid,
  store_name       text,
  store_code       text,
  outcome          text,
  code             text,
  from_employee_id uuid,
  from_name        text,
  to_employee_id   uuid,
  to_name          text,
  current_ids      uuid[],
  base_ids         uuid[])
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_client uuid;
  r        record;
  s        record;
  v_type   text;
  v_status text;
BEGIN
  SELECT p.client_id INTO v_client FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  FOR r IN
    SELECT pr.detachment_id AS det_id, pr.proposed_employee_id AS to_id, pr.base_employee_ids AS row_base,
           d.name AS dname, m.store_code AS dcode
      FROM public.sa_territory_proposal_rows pr
      LEFT JOIN public.detachments d ON d.id = pr.detachment_id
      LEFT JOIN public.mcdo_stores m ON m.detachment_id = pr.detachment_id
     WHERE pr.proposal_id = p_proposal_id
     ORDER BY pr.detachment_id
  LOOP
    detachment_id := r.det_id;  store_name := r.dname;  store_code := r.dcode;
    outcome := NULL;  code := NULL;  from_employee_id := NULL;  from_name := NULL;
    to_employee_id := r.to_id;  to_name := NULL;  current_ids := NULL;  base_ids := r.row_base;

    SELECT e.full_name INTO to_name FROM public.employees e WHERE e.id = r.to_id;

    SELECT st.problem, st.base_ids INTO s FROM public.sa_territory_store_state(v_client, r.det_id) st;
    IF s.problem IN ('terminated_store', 'store_not_eligible') THEN
      outcome := 'refused';  code := s.problem;
      RETURN NEXT;  CONTINUE;
    END IF;
    IF r.to_id IS NULL THEN
      outcome := 'refused';  code := 'unresolved';
      RETURN NEXT;  CONTINUE;
    END IF;
    SELECT e.employee_type, e.status INTO v_type, v_status FROM public.employees e WHERE e.id = r.to_id;
    IF NOT FOUND OR v_type IS DISTINCT FROM 'sa' OR coalesce(v_status, '') = ANY (public.sa_territory_inactive_statuses()) THEN
      outcome := 'refused';  code := 'inactive_target';
      RETURN NEXT;  CONTINUE;
    END IF;
    IF s.problem = 'needs_review' THEN
      outcome := 'refused';  code := 'needs_review';
      RETURN NEXT;  CONTINUE;
    END IF;

    current_ids := s.base_ids;                       -- clean state: {} or {one id}
    IF cardinality(current_ids) = 1 THEN
      from_employee_id := current_ids[1];
      SELECT e.full_name INTO from_name FROM public.employees e WHERE e.id = from_employee_id;
    END IF;

    IF current_ids = ARRAY[r.to_id] THEN
      outcome := 'in_place';
    ELSIF current_ids IS DISTINCT FROM r.row_base THEN
      outcome := 'refused';  code := 'conflict';
    ELSE
      outcome := 'change';
    END IF;
    RETURN NEXT;
  END LOOP;
END
$fn$;

REVOKE ALL ON FUNCTION public.sa_territory_group_snapshot(uuid), public.sa_territory_apply_plan(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_territory_group_snapshot(uuid), public.sa_territory_apply_plan(uuid) TO service_role;

-- ===== the always-on SA-write lock (Codex R1-B1) ============================================================================
-- store_groups_lock_first() takes the 'store_group_renumber' advisory lock only while SOME client has gapless_store_groups. Without it, Apply
-- on an EMPTY store holds no row an ordinary assignment insert needs (its FK check only key-shares the detachment), the SA-uniqueness trigger
-- counts only committed rows, and the unique key is (detachment_id, employee_id): both transactions can commit and leave two SAs on one store
-- although Apply reported its compare-and-set as held. This statement trigger takes a second advisory lock, 'sa_territory_write', regardless
-- of the flag, BEFORE any row of the statement is touched. Order: it is named zz_... so that, when the flag is on, it fires AFTER
-- store_groups_lock_sup and every path takes store_group_renumber first, sa_territory_write second (Apply does too). A different key, not
-- store_group_renumber itself, so a transaction's store-group lock state still means "a gapless client exists" (reclassify_employee's test).
-- Cost: assignment writes serialise on one lock even with store groups off (they already do on every stack where a client has them on).
CREATE OR REPLACE FUNCTION public.sa_territory_write_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('sa_territory_write'));
  RETURN NULL;
END
$fn$;

REVOKE ALL ON FUNCTION public.sa_territory_write_lock() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS zz_sa_territory_write_lock ON public.detachment_supervisors;
CREATE TRIGGER zz_sa_territory_write_lock BEFORE INSERT OR UPDATE OR DELETE ON public.detachment_supervisors
  FOR EACH STATEMENT EXECUTE FUNCTION public.sa_territory_write_lock();

-- ===== sa_territory_apply ===================================================================================================
CREATE OR REPLACE FUNCTION public.sa_territory_apply(
  p_actor uuid, p_proposal_id uuid, p_dry_run boolean DEFAULT true, p_expected_diff_hash text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_dry        boolean := coalesce(p_dry_run, true);
  v_client     uuid;
  v_status     text;
  v_result     jsonb;
  v_dets       uuid[];
  v_set        uuid[];
  v_set2       uuid[];
  v_refusals   jsonb;
  v_changes    jsonb;
  v_inplace    jsonb;
  v_hash       text;
  v_n_changed  integer;
  v_n_inplace  integer;
  v_before_g   jsonb;
  v_after_g    jsonb;
  v_log_mark   bigint;
  v_runs       jsonb;
  c            record;
  v_old        record;
  v_before     jsonb;
  v_after      jsonb;
  v_new_id     uuid;
BEGIN
  -- (0) Actor first: plain reads, no lock, 42501 like B's functions. Then the lock budget for everything below.
  PERFORM public.sa_territory_require_actor(p_actor);
  PERFORM set_config('lock_timeout', '5s', true);

  BEGIN
    -- (1) advisory locks FIRST (store_group_renumber, the key of move_store_group_branch and the statement triggers)
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
    -- (1b) the always-on SA-write lock (trigger zz_sa_territory_write_lock takes it for every other writer of detachment_supervisors)
    PERFORM pg_advisory_xact_lock(hashtext('sa_territory_write'));

    -- (2) the proposal row; freezes the draft rows (every B row function takes only this lock)
    SELECT p.status, p.client_id, p.apply_result INTO v_status, v_client, v_result
      FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
    END IF;
    IF v_status = 'applied' THEN
      RETURN jsonb_build_object('ok', true, 'status', 'already_applied', 'result', v_result);
    END IF;
    IF v_status = 'discarded' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'discarded');
    END IF;

    -- (3a) the source + target SA set and the stores
    SELECT coalesce(array_agg(pr.detachment_id ORDER BY pr.detachment_id), '{}') INTO v_dets
      FROM public.sa_territory_proposal_rows pr WHERE pr.proposal_id = p_proposal_id;
    SELECT coalesce(array_agg(x.emp ORDER BY x.emp), '{}') INTO v_set FROM (
      SELECT pr.proposed_employee_id AS emp FROM public.sa_territory_proposal_rows pr
       WHERE pr.proposal_id = p_proposal_id AND pr.proposed_employee_id IS NOT NULL
      UNION
      SELECT ds.employee_id FROM public.detachment_supervisors ds
       WHERE ds.detachment_id = ANY (v_dets) AND ds.position = 'Security Assistant') x;

    -- (3b) employees FOR SHARE NOWAIT by id: a status writer holding the row => 55P03 => busy (we never wait on an employee row)
    PERFORM e.id FROM public.employees e WHERE e.id = ANY (v_set) ORDER BY e.id FOR SHARE NOWAIT;
    -- (4)  detachments FOR NO KEY UPDATE (ordinary assignment inserts only key-share them), linked mcdo_stores FOR SHARE, by id
    PERFORM d.id FROM public.detachments d WHERE d.id = ANY (v_dets) ORDER BY d.id FOR NO KEY UPDATE;
    PERFORM m.id FROM public.mcdo_stores m WHERE m.detachment_id = ANY (v_dets) ORDER BY m.id FOR SHARE;
    -- (5)  the stores' supervisor rows (every position: the clean-state test reads them) FOR UPDATE by id
    PERFORM ds.id FROM public.detachment_supervisors ds WHERE ds.detachment_id = ANY (v_dets) ORDER BY ds.id FOR UPDATE;

    -- a writer that slipped in between (3a) and (5) changed who the source SAs are: busy, nothing written
    SELECT coalesce(array_agg(x.emp ORDER BY x.emp), '{}') INTO v_set2 FROM (
      SELECT pr.proposed_employee_id AS emp FROM public.sa_territory_proposal_rows pr
       WHERE pr.proposal_id = p_proposal_id AND pr.proposed_employee_id IS NOT NULL
      UNION
      SELECT ds.employee_id FROM public.detachment_supervisors ds
       WHERE ds.detachment_id = ANY (v_dets) AND ds.position = 'Security Assistant') x;
    IF v_set2 IS DISTINCT FROM v_set THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'busy');
    END IF;

    -- (6) revalidate everything, collecting refusals; one diff feeds the dry run, the hash and the real run
    SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', q.detachment_id, 'store_name', q.store_name, 'store_code', q.store_code,
                                                 'code', q.code)
                             || CASE WHEN q.code = 'conflict'
                                     THEN jsonb_build_object('current_employee_ids', to_jsonb(q.current_ids), 'base_employee_ids', to_jsonb(q.base_ids))
                                     ELSE '{}'::jsonb END
                             ORDER BY q.detachment_id), '[]'::jsonb)
      INTO v_refusals FROM public.sa_territory_apply_plan(p_proposal_id) q WHERE q.outcome = 'refused';
    IF jsonb_array_length(v_refusals) > 0 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'refused', 'refusals', v_refusals);
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', q.detachment_id, 'store_name', q.store_name, 'store_code', q.store_code,
                                                 'from_employee_id', q.from_employee_id, 'from_name', q.from_name,
                                                 'to_employee_id', q.to_employee_id, 'to_name', q.to_name) ORDER BY q.detachment_id), '[]'::jsonb),
           md5(coalesce(jsonb_agg(jsonb_build_object('d', q.detachment_id, 'f', q.from_employee_id, 't', q.to_employee_id)
                                  ORDER BY q.detachment_id)::text, '[]'))
      INTO v_changes, v_hash FROM public.sa_territory_apply_plan(p_proposal_id) q WHERE q.outcome = 'change';
    SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', q.detachment_id, 'store_name', q.store_name, 'store_code', q.store_code)
                              ORDER BY q.detachment_id), '[]'::jsonb)
      INTO v_inplace FROM public.sa_territory_apply_plan(p_proposal_id) q WHERE q.outcome = 'in_place';
    v_n_changed := jsonb_array_length(v_changes);
    v_n_inplace := jsonb_array_length(v_inplace);

    IF v_dry THEN
      RETURN jsonb_build_object('ok', true, 'dry_run', true, 'diff_hash', v_hash, 'changes', v_changes, 'already_in_place', v_inplace);
    END IF;
    IF p_expected_diff_hash IS DISTINCT FROM v_hash THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'diff_changed', 'diff_hash', v_hash);
    END IF;

    -- (7) real run. Group state BEFORE the first write.
    v_before_g := public.sa_territory_group_snapshot(v_client);
    PERFORM set_config('app.sa_territory_fn', '1', true);

    FOR c IN SELECT (ch ->> 'detachment_id')::uuid AS det_id, ch ->> 'store_name' AS store_name, ch ->> 'store_code' AS store_code,
                    (ch ->> 'from_employee_id')::uuid AS from_id, (ch ->> 'to_employee_id')::uuid AS to_id,
                    ch ->> 'from_name' AS from_name, ch ->> 'to_name' AS to_name
               FROM jsonb_array_elements(v_changes) WITH ORDINALITY AS t(ch, ord) ORDER BY t.ord
    LOOP
      -- the old SA-position row (clean state: at most one): kept verbatim in before_rows, its shift / label inherited
      SELECT ds.id, ds.shift, ds.promotion_order_label INTO v_old
        FROM public.detachment_supervisors ds WHERE ds.detachment_id = c.det_id AND ds.position = 'Security Assistant';
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', ds.id, 'detachment_id', ds.detachment_id, 'employee_id', ds.employee_id,
                                                   'position', ds.position, 'shift', ds.shift,
                                                   'promotion_order_label', ds.promotion_order_label, 'created_at', ds.created_at)
                               ORDER BY ds.id), '[]'::jsonb)
        INTO v_before FROM public.detachment_supervisors ds WHERE ds.detachment_id = c.det_id AND ds.position = 'Security Assistant';

      -- delete the old row FIRST (the SA-uniqueness trigger counts employee_type 'sa' rows), by position only
      DELETE FROM public.detachment_supervisors ds WHERE ds.detachment_id = c.det_id AND ds.position = 'Security Assistant';
      INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift, promotion_order_label)
      VALUES (c.det_id, c.to_id, 'Security Assistant', v_old.shift, v_old.promotion_order_label)
      RETURNING id INTO v_new_id;
      SELECT jsonb_build_array(jsonb_build_object('id', ds.id, 'detachment_id', ds.detachment_id, 'employee_id', ds.employee_id,
                                                  'position', ds.position, 'shift', ds.shift,
                                                  'promotion_order_label', ds.promotion_order_label, 'created_at', ds.created_at))
        INTO v_after FROM public.detachment_supervisors ds WHERE ds.id = v_new_id;

      INSERT INTO public.sa_territory_apply_records
        (proposal_id, detachment_id, store_name, store_code, before_rows, after_rows, before_names, after_names, applied_by)
      VALUES (p_proposal_id, c.det_id, c.store_name, c.store_code, v_before, v_after,
              CASE WHEN c.from_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id', c.from_id, 'name', c.from_name)) END,
              jsonb_build_array(jsonb_build_object('id', c.to_id, 'name', c.to_name)),
              p_actor);
    END LOOP;

    -- flush the store-group renumbering inside this transaction (0 for a client without gapless_store_groups; it also cleans the
    -- dirty set, so the deferred commit-time flush has nothing left to do). Nothing changed = nothing to renumber.
    v_log_mark := coalesce((SELECT max(l.id) FROM public.store_group_renumber_log l), 0);
    IF v_n_changed > 0 THEN
      PERFORM public.renumber_store_groups(v_client, 'rpc:territory_apply');
    END IF;
    SELECT coalesce(jsonb_agg(DISTINCT l.run_id), '[]'::jsonb) INTO v_runs
      FROM public.store_group_renumber_log l WHERE l.id > v_log_mark AND l.client_id = v_client;
    v_after_g := public.sa_territory_group_snapshot(v_client);

    INSERT INTO public.sa_territory_apply_group_state (proposal_id, client_id, groups_before, groups_after, renumber_run_ids, applied_by)
    VALUES (p_proposal_id, v_client, v_before_g, v_after_g, v_runs, p_actor);

    v_result := jsonb_build_object('stores_changed', v_n_changed, 'stores_already_in_place', v_n_inplace, 'diff_hash', v_hash);
    UPDATE public.sa_territory_proposals
       SET status = 'applied', applied_by = p_actor, applied_at = now(), apply_result = v_result, updated_at = now()
     WHERE id = p_proposal_id;
    PERFORM set_config('app.sa_territory_fn', '', true);

    RETURN jsonb_build_object('ok', true, 'dry_run', false, 'status', 'applied', 'result', v_result);
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'busy');
  END;
END
$fn$;

COMMENT ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) IS
  'Applies (or dry-runs) a draft proposal: lock order advisory -> proposal -> employees NOWAIT -> detachments -> supervisor rows, full revalidation, per-store compare-and-set, all-or-nothing, immutable before / after records. SECURITY DEFINER, service_role only. See the migration header for the contract.';

REVOKE ALL ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) TO service_role;

-- Postcondition (catalog only, replay-safe): problems accumulate, one raise.
DO $verify_sa_territory_apply$
DECLARE
  problems text[] := ARRAY[]::text[];
  f text;
  v_cfg text[];
BEGIN
  FOREACH f IN ARRAY ARRAY['public.sa_territory_apply(uuid,uuid,boolean,text)']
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
  FOREACH f IN ARRAY ARRAY['public.sa_territory_apply_plan(uuid)', 'public.sa_territory_group_snapshot(uuid)']
  LOOP
    IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') OR has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN
      problems := problems || (f || ' executable by a session role')::text;
    END IF;
  END LOOP;
  FOREACH f IN ARRAY ARRAY['public.sa_territory_apply_records', 'public.sa_territory_apply_group_state']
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
  IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'sa_territory_apply_%guard%'
        AND tgrelid IN ('public.sa_territory_apply_records'::regclass, 'public.sa_territory_apply_group_state'::regclass)) <> 4 THEN
    problems := problems || 'expected four sa_territory apply-record guard triggers (row + truncate on each table)'::text;
  END IF;
  f := 'public.sa_territory_write_lock()';
  IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') OR has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN
    problems := problems || (f || ' executable by a session role')::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                  WHERE t.tgrelid = 'public.detachment_supervisors'::regclass AND t.tgname = 'zz_sa_territory_write_lock' AND NOT t.tgisinternal
                    AND t.tgfoid = f::regprocedure AND t.tgenabled = 'O'
                    AND (t.tgtype & 1) = 0 AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 8) = 8 AND (t.tgtype & 16) = 16) THEN
    problems := problems || 'zz_sa_territory_write_lock is missing, disabled or not BEFORE INSERT OR UPDATE OR DELETE FOR EACH STATEMENT'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_territory_apply postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_sa_territory_apply$;
