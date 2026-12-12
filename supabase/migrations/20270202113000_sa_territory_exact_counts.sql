-- SA territories editor (#3456, #3457): exact "no change" / "moves" totals from the write itself.
--
-- The editor described a rebase / import by diffing rows it read back AFTER the write commits (and, for a rebase, its tab's
-- possibly stale local bases), so a second editor's change in between, or a second tab that had already rebased the same row,
-- showed up as THIS call's result ("Rebased 0 moves; 1 now changes nothing"). Both RPCs now count inside their own transaction.
--
-- Rule (the editor's `baseIsProposed`, TerritoryClient.tsx): a row is "no change" when it proposes an employee and its saved
-- base is exactly that one employee (ARRAY[proposed_employee_id]). A label-only (TBD) row proposes no employee, so it is never
-- no change: it is a move (the overlay draws it as a label assignee, which differs from any current assignee). Every other
-- written row is a move.
--   * sa_territory_rebase_rows: new key `no_change` = rows THIS call re-based whose new base is exactly their proposed employee.
--     A row another call already re-based is not touched here, so it is not counted.
--   * sa_territory_import_rows: new keys `no_change` (rows written with employee_id whose server-derived base is ARRAY[employee_id])
--     and `moves` (= upserted - no_change).
-- Every existing key, the signature, SECURITY DEFINER, search_path, comment and grants stay: CREATE OR REPLACE only, never a DROP
-- (a drop + create re-grants anon). A revert is re-running the two bodies of 20261117100000_sa_territory_proposals.sql.

-- definer-grant-ok: sa_territory_rebase_rows — CREATE OR REPLACE only; 20261117100000_sa_territory_proposals.sql already revoked PUBLIC and granted service_role, and a replace keeps both.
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
  v_no_change   integer := 0;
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

  FOR r IN SELECT pr.detachment_id, pr.base_employee_ids, pr.proposed_employee_id FROM public.sa_territory_proposal_rows pr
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
      -- Count only a row the UPDATE really hit: an employee / store delete cascades to the row without taking the proposal lock.
      IF FOUND THEN
        v_rebased := v_rebased + 1;
        IF r.proposed_employee_id IS NOT NULL AND s.base_ids = ARRAY[r.proposed_employee_id] THEN
          v_no_change := v_no_change + 1;
        END IF;
      END IF;
    END IF;
  END LOOP;
  IF v_rebased > 0 THEN
    UPDATE public.sa_territory_proposals SET updated_at = now() WHERE id = p_proposal_id;
  END IF;
  RETURN jsonb_build_object('rebased', v_rebased, 'no_change', v_no_change, 'ineligible', to_jsonb(v_ineligible), 'needs_review', to_jsonb(v_review));
END
$fn$;

-- definer-grant-ok: sa_territory_import_rows — CREATE OR REPLACE only; 20261117100000_sa_territory_proposals.sql already revoked PUBLIC and granted service_role, and a replace keeps both.
CREATE OR REPLACE FUNCTION public.sa_territory_import_rows(p_actor uuid, p_proposal_id uuid, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_client     uuid;
  v_status     text;
  v_el         jsonb;
  v_idx        integer := 0;
  v_det        uuid;
  v_emp        uuid;
  v_label      text;
  v_problem    text;
  v_base       uuid[];
  v_seen       uuid[] := '{}';
  v_refused    jsonb := '[]'::jsonb;
  v_n          integer := 0;
  v_no_change  integer := 0;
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
      IF v_emp IS NOT NULL AND v_base = ARRAY[v_emp] THEN
        v_no_change := v_no_change + 1;
      END IF;
    END IF;
  END LOOP;

  IF jsonb_array_length(v_refused) > 0 THEN
    RAISE EXCEPTION 'sa_territory: import_rejected' USING ERRCODE = '22023', DETAIL = v_refused::text;
  END IF;
  UPDATE public.sa_territory_proposals SET updated_at = now() WHERE id = p_proposal_id;
  RETURN jsonb_build_object('upserted', v_n, 'moves', v_n - v_no_change, 'no_change', v_no_change);
END
$fn$;
