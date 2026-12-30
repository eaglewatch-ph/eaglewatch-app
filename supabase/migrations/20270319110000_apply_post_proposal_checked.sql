-- 20270319110000_apply_post_proposal_checked.sql
-- An approval is held to the revision the admin confirmed. apply_post_proposal checks only status = 'submitted', and a submitted request can be
-- withdrawn, changed and sent again under the same id, so the changed one could be published unseen. apply_post_proposal_checked refuses unless the
-- request's updated_at (moved by every write to it) is still the one the admin was shown, then hands over to apply_post_proposal.
-- ADDITIVE: apply_post_proposal is not restated or changed. ROLLBACK: drop function public.apply_post_proposal_checked(uuid, uuid, boolean, timestamptz)
-- (only after the app stops calling it).
-- LOCK ORDER as in 20270122100000_apply_post_proposal_site_lock_first.sql: the site row (FOR KEY SHARE) first, then the proposal row, the order
-- merge_detachment uses. Refusals are P0001 (shown to the admin as written), never 40001, which PostgREST retries without end.

CREATE OR REPLACE FUNCTION public.apply_post_proposal_checked(p_proposal_id uuid, p_reviewer uuid, p_enable_dar boolean, p_expected_updated_at timestamptz)
RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_site     uuid;
  v_now_site uuid;
  v_updated  timestamptz;
BEGIN
  -- Never a silent skip of the check, and apply_post_proposal's own default for p_enable_dar is TRUE.
  IF p_expected_updated_at IS NULL OR p_enable_dar IS NULL THEN
    RAISE EXCEPTION 'The version of the request and the DAR choice are both required to approve it.' USING ERRCODE = 'P0001';
  END IF;

  SELECT detachment_id INTO v_site FROM public.detachment_post_proposals WHERE id = p_proposal_id;
  PERFORM 1 FROM public.detachments WHERE id = v_site FOR KEY SHARE;

  SELECT detachment_id, updated_at INTO v_now_site, v_updated FROM public.detachment_post_proposals WHERE id = p_proposal_id FOR UPDATE;
  IF NOT FOUND OR v_now_site IS DISTINCT FROM v_site OR v_updated IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'This request was changed after you opened it, so nothing was approved. Reload the page to see the changes, then approve it again.' USING ERRCODE = 'P0001';
  END IF;

  RETURN public.apply_post_proposal(p_proposal_id, p_reviewer, p_enable_dar);
END $$;

REVOKE ALL ON FUNCTION public.apply_post_proposal_checked(uuid, uuid, boolean, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_post_proposal_checked(uuid, uuid, boolean, timestamptz) TO service_role;
