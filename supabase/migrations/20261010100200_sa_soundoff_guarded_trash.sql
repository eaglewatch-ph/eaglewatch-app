-- supabase/migrations/20261010100200_sa_soundoff_guarded_trash.sql
--
-- SA payroll PR 4a-2 (migration C): multi-row Trash for the duplicate-merge flow, under the same per-SA lock as the
-- correction RPCs and REFUSED in a settled period for everyone (no admin exception: to merge inside a settled period,
-- send the period back first). Depends on migration B (20261010100100): it reuses its helpers instead of repeating their rules,
-- so apply, revert and Trash cannot drift:
--   sa_correction_actor_status    admin tier AND an ACTIVE profile AND never the SA's own / linked login
--   sa_correction_windows         which SA payroll windows an instant set touches
--   sa_soundoff_fingerprint       hash of the SA's rows (deleted included) in those windows, ms precision, C-collated ids
--   sa_correction_settled_periods settled DMC (submitted OR decided) in any affected window, matched by window (twins)
-- SECURITY INVOKER on purpose (PR 4a plan, decision 1): service_role has BYPASSRLS and table grants; definer would add nothing.
--
-- p_ts is the instant set T the caller fingerprinted: the submitted_at of every row it means to trash PLUS anything else it wants the
-- fingerprint to cover. The function adds the submitted_at of every row in p_ids itself (so a caller that forgets one cannot make the
-- window set smaller than the rows being deleted), but it cannot add a window the caller left out of its own fingerprint: the two hashes
-- are then taken over different windows and the call returns conflict. That is intended and pinned by the cut-off boundary arm.
--
-- Lock order is the one apply and revert take, in the same shape:
--   1) the per-SA advisory lock (the key submit_sa_payroll_dmc and the correction RPCs take);
--   2) ONE `ORDER BY s.id FOR UPDATE` over the SA's rows in every affected window UNION the named rows (never a second, later lock).
-- NO option_list lock, unlike apply: sa_soundoffs carries `option_list_lock_soundoffs`, a statement-level
-- BEFORE INSERT OR UPDATE OF cities trigger (20261006160000) that takes the shared option_list lock, and this function only UPDATEs
-- deleted_at / deleted_by / updated_at / last_edited_by, so the trigger never fires and the function never waits for that lock (a property
-- arm holds option_list EXCLUSIVE while it runs). A row-order cycle with a rename that updates the same SA's rows can still end in 40P01
-- (detected by Postgres, one side aborted, nothing written by this function; the app retries once). Every row predicate carries the owner (`sa_id = p_sa_id`): another SA's row is never
-- locked, counted or written, whatever ids the caller passes.

-- BEGIN GTRASH
CREATE OR REPLACE FUNCTION public.trash_sa_soundoffs_guarded(
  p_actor                uuid,
  p_sa_id                uuid,
  p_ids                  uuid[],
  p_ts                   timestamptz[],
  p_expected_fingerprint text,
  p_reason               text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor text;
  v_ts    timestamptz[];
  v_n     bigint;
  v_rc    bigint;
  v_codes text[];
  v_win   jsonb;
BEGIN
  -- 1) arguments: a malformed call is a programming error, not a business outcome
  IF p_actor IS NULL OR p_sa_id IS NULL OR p_expected_fingerprint IS NULL THEN
    RAISE EXCEPTION 'trash_sa_soundoffs_guarded: actor, SA and fingerprint are required' USING ERRCODE = '22023';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'trash_sa_soundoffs_guarded: 1 to 10 sound-off ids are required' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_ids) x WHERE x IS NULL)
     OR (SELECT count(DISTINCT x) FROM unnest(p_ids) x) <> cardinality(p_ids) THEN
    RAISE EXCEPTION 'trash_sa_soundoffs_guarded: sound-off ids must be distinct and non-null' USING ERRCODE = '22023';
  END IF;
  -- p_reason is VALIDATED ONLY and never stored here (sa_soundoffs has no reason column): the caller writes it to the audit log.
  IF p_reason IS NULL OR char_length(btrim(p_reason)) = 0 OR char_length(p_reason) > 500 THEN
    RAISE EXCEPTION 'trash_sa_soundoffs_guarded: a reason is required (1-500 chars)' USING ERRCODE = '22023';
  END IF;

  -- 2) per-SA serialization point (shared with submit_sa_payroll_dmc, apply and revert)
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || p_sa_id::text));

  -- 3) admin tier, active, never the SA's own record (shared with apply and revert)
  v_actor := public.sa_correction_actor_status(p_actor, p_sa_id);
  IF v_actor IS DISTINCT FROM 'ok' THEN RETURN jsonb_build_object('status', v_actor); END IF;

  -- 4) the instant set: the caller's T plus the submitted_at of every named row of THIS SA. submitted_at changes only through these RPCs
  --    (guard trigger + the per-SA lock), so reading it before the row locks is stable. Then the SA's rows in every affected window AND the
  --    named rows: ONE id-ordered lock set (a named row in a period with no SA window is covered by the id branch, never by a later lock).
  v_ts := coalesce(p_ts, ARRAY[]::timestamptz[])
          || ARRAY(SELECT s.submitted_at FROM public.sa_soundoffs s WHERE s.id = ANY (p_ids) AND s.sa_id = p_sa_id);
  PERFORM 1 FROM public.sa_soundoffs s
   WHERE (s.sa_id = p_sa_id
          AND EXISTS (SELECT 1 FROM public.sa_correction_windows(v_ts) w WHERE s.submitted_at >= w.lo AND s.submitted_at < w.hi))
      OR (s.sa_id = p_sa_id AND s.id = ANY (p_ids))
   ORDER BY s.id FOR UPDATE;

  -- 5) nothing changed since the caller looked. First the TOCTOU re-read: the instant set was read BEFORE the row locks, and a lock-less service_role
  --    UPDATE may have moved a named row in between (e.g. a row outside every window into a settled one, which the fingerprint over the old
  --    windows cannot see). Now that the rows are locked, every named row's submitted_at must still be one of the instants the windows came from.
  IF EXISTS (SELECT 1 FROM public.sa_soundoffs s
              WHERE s.id = ANY (p_ids) AND s.sa_id = p_sa_id
                AND NOT coalesce(s.submitted_at = ANY (v_ts), false)) THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;
  IF public.sa_soundoff_fingerprint(p_sa_id, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;

  -- 6) every id is a LIVE sound-off of this SA (another SA's row, a missing id and an already-trashed row all count as not matching)
  SELECT count(*) INTO v_n FROM public.sa_soundoffs s
   WHERE s.id = ANY (p_ids) AND s.sa_id = p_sa_id AND s.deleted_at IS NULL;
  IF v_n <> cardinality(p_ids) THEN
    RETURN jsonb_build_object('status', 'invalid', 'detail', 'ids');
  END IF;

  -- 7) a settled DMC (submitted OR decided, any twin) in any affected window refuses, for everyone
  v_codes := public.sa_correction_settled_periods(p_sa_id, v_ts);
  IF v_codes IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'submitted_window', 'periods', to_jsonb(v_codes));
  END IF;

  -- 8) all or nothing: ONE statement, and a short count rolls the whole call back
  UPDATE public.sa_soundoffs
     SET deleted_at = now(), deleted_by = p_actor, updated_at = now(), last_edited_by = p_actor
   WHERE id = ANY (p_ids) AND sa_id = p_sa_id AND deleted_at IS NULL;
  GET DIAGNOSTICS v_rc = ROW_COUNT;
  IF v_rc <> cardinality(p_ids) THEN
    RAISE EXCEPTION 'trash_sa_soundoffs_guarded: trashed % of % rows, rolled back', v_rc, cardinality(p_ids);
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('start', w.start_date, 'end', w.end_date) ORDER BY w.start_date), '[]'::jsonb)
    INTO v_win FROM public.sa_correction_windows(v_ts) w;
  RETURN jsonb_build_object('status', 'trashed', 'count', v_rc, 'windows', v_win);
END;
$$;

REVOKE ALL ON FUNCTION public.trash_sa_soundoffs_guarded(uuid, uuid, uuid[], timestamptz[], text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trash_sa_soundoffs_guarded(uuid, uuid, uuid[], timestamptz[], text, text) TO service_role;

-- Postcondition (house pattern: accumulate, raise once). Reads the catalog, not the repo.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sig    text := 'public.trash_sa_soundoffs_guarded(uuid, uuid, uuid[], timestamptz[], text, text)';
  v_oid    oid;
BEGIN
  v_oid := to_regprocedure(v_sig);
  IF v_oid IS NULL THEN
    problems := problems || format('%s does not exist', v_sig);
  ELSE
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_oid) THEN
      problems := problems || format('%s is SECURITY DEFINER', v_sig);
    END IF;
    IF NOT coalesce((SELECT p.proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc p WHERE p.oid = v_oid), false) THEN
      problems := problems || format('%s does not pin search_path', v_sig);
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
      problems := problems || format('service_role cannot EXECUTE %s', v_sig);
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
      problems := problems || format('authenticated can EXECUTE %s', v_sig);
    END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
      problems := problems || format('anon can EXECUTE %s', v_sig);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      problems := problems || format('PUBLIC can EXECUTE %s', v_sig);
    END IF;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoff_guarded_trash postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END GTRASH
