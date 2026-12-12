-- Helper RPC used by scripts/resolve_skipped_conflicts_2026_05_28.py to
-- set the loser's person_group_id to match the winner's, marking the two
-- DB rows as "probably the same person" without merging them (safer than
-- a hard merge that could break FK references).

CREATE OR REPLACE FUNCTION public._link_typo_pair(loser_name text, winner_name text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_winner_pgid uuid;
  v_updated     int;
BEGIN
  SELECT person_group_id INTO v_winner_pgid
  FROM public.employees
  WHERE lower(trim(full_name)) = lower(trim(winner_name))
    AND guard_code IS NOT NULL
    AND person_group_id IS NOT NULL
  ORDER BY created_at ASC
  LIMIT 1;

  IF v_winner_pgid IS NULL THEN
    RETURN jsonb_build_object('updated', 0, 'note', 'winner_not_found');
  END IF;

  UPDATE public.employees
  SET person_group_id = v_winner_pgid
  WHERE lower(trim(full_name)) = lower(trim(loser_name))
    AND person_group_id IS DISTINCT FROM v_winner_pgid;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN jsonb_build_object('updated', v_updated, 'winner_pgid', v_winner_pgid);
END;
$$;

REVOKE ALL ON FUNCTION public._link_typo_pair(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public._link_typo_pair(text, text) TO service_role;
