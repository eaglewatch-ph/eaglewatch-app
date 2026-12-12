-- Replace a draft and its items in one transaction. An item constraint failure
-- rolls back the parent version and the deletion, preserving the prior draft.
-- SECURITY INVOKER deliberately retains authenticated caller RLS on every row.
CREATE OR REPLACE FUNCTION public.save_post_proposal_draft(
  p_detachment_id uuid,
  p_proposal_id uuid,
  p_expected_updated_at timestamptz,
  p_items jsonb
) RETURNS TABLE(proposal_id uuid, updated_at timestamptz)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_parent public.detachment_post_proposals%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR NOT COALESCE(public.is_active_user(), false) THEN
    RAISE EXCEPTION 'An active staff account is required.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.id = v_uid
      AND p.roles && ARRAY['admin', 'super_admin', 'department_manager', 'supervisor']::text[]
  ) THEN
    RAISE EXCEPTION 'An admin or supervisor account is required.' USING ERRCODE = '42501';
  END IF;
  IF p_detachment_id IS NULL OR p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'A detachment and an item array are required.' USING ERRCODE = '22023';
  END IF;

  IF p_proposal_id IS NULL THEN
    IF p_expected_updated_at IS NOT NULL THEN
      RAISE EXCEPTION 'Reload the proposal before saving.' USING ERRCODE = 'EWT01';
    END IF;
    BEGIN
      INSERT INTO public.detachment_post_proposals(detachment_id, proposed_by, status)
      VALUES (p_detachment_id, v_uid, 'draft') RETURNING * INTO v_parent;
    EXCEPTION WHEN unique_violation THEN
      -- Includes concurrent first saves: never adopt and overwrite their draft.
      RAISE EXCEPTION 'A proposal already exists. Reload before saving.' USING ERRCODE = 'EWT01';
    END;
  ELSE
    SELECT p.* INTO v_parent FROM public.detachment_post_proposals p
    WHERE p.id = p_proposal_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Proposal not found or not accessible.' USING ERRCODE = '42501';
    END IF;
    IF v_parent.detachment_id IS DISTINCT FROM p_detachment_id OR v_parent.template_name IS NOT NULL THEN
      RAISE EXCEPTION 'This is not a draft for this detachment.' USING ERRCODE = '42501';
    END IF;
    IF v_parent.status <> 'draft' OR p_expected_updated_at IS NULL
       OR v_parent.updated_at IS DISTINCT FROM p_expected_updated_at THEN
      RAISE EXCEPTION 'This proposal changed. Reload before saving.' USING ERRCODE = 'EWT01';
    END IF;
    -- The row lock is held until all item writes commit. Readers continue to
    -- see the old complete snapshot, never a claimed version with partial items.
    UPDATE public.detachment_post_proposals p SET updated_at = clock_timestamp()
    WHERE p.id = v_parent.id RETURNING p.* INTO v_parent;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'You cannot edit this proposal.' USING ERRCODE = '42501';
    END IF;
  END IF;

  DELETE FROM public.detachment_post_proposal_items i WHERE i.proposal_id = v_parent.id;
  INSERT INTO public.detachment_post_proposal_items (
    proposal_id, op, post_id, expected_updated_at, sort_order,
    post_code, post_name, shift_filter, command_role, days_active, post_type,
    area_id, area_name, ds_start, ds_end, ns_start, ns_end, note
  )
  SELECT v_parent.id, i.op, i.post_id, i.expected_updated_at, COALESCE(i.sort_order, 0),
    i.post_code, i.post_name, i.shift_filter, i.command_role, i.days_active, i.post_type,
    i.area_id, i.area_name, i.ds_start, i.ds_end, i.ns_start, i.ns_end, i.note
  FROM jsonb_to_recordset(p_items) AS i (
    op text, post_id uuid, expected_updated_at timestamptz, sort_order integer,
    post_code text, post_name text, shift_filter text, command_role text,
    days_active text[], post_type text, area_id uuid, area_name text,
    ds_start time, ds_end time, ns_start time, ns_end time, note text
  );
  RETURN QUERY SELECT v_parent.id, v_parent.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.save_post_proposal_draft(uuid, uuid, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_post_proposal_draft(uuid, uuid, timestamptz, jsonb) TO authenticated;
