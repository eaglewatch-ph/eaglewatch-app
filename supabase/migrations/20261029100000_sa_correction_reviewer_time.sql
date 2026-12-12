-- supabase/migrations/20261029100000_sa_correction_reviewer_time.sql
--
-- SA payroll follow-ups, item A: a reviewer can APPROVE a correction request at a DIFFERENT time, in one locked step.
-- WHAT
--   1. sa_soundoff_corrections.reviewer_proposed_at: the instant the reviewer applied when it differs from the SA's proposed_at
--      (proposed_at is never overwritten - it stays "what the SA asked for").
--   2. CHECK sa_soundoff_corrections_reviewer_time_decided: only a DECIDED time-kind row (applied / reverted, decided_by + decided_at set,
--      proposed_at not null) may carry it. The SA INSERT policy (20261014140000) requires decided_by IS NULL, so a session can never insert
--      one: no policy change is needed (no policy snapshot churn). It also keeps the column off waiting, day-off and trash rows.
--   3. apply_sa_soundoff_correction_adjusted(correction, actor, fingerprint, note, reviewer_time): stores the reviewer's time AND applies it in
--      ONE service-role transaction. It is a copy of apply_sa_soundoff_correction (20261010100100, the only definition) - same per-SA advisory
--      lock, same option_list lock, same id-ordered row locks, same fingerprint / snapshot / settled-period / shape / clash / day-off checks, same
--      actor and own-record refusals - whose ONLY differences are listed after the "ONLY differences" marker inside it and pinned by the parity
--      test __tests__/lib/sa-payroll/corrections/apply-adjusted-parity.test.ts. Everything downstream of the override reads the EDITED time
--      (affected windows, lock set, fingerprint, settled check, future check, shape, clash, the write), so a time moved into a settled period is
--      refused exactly like any other. reviewer_proposed_at is written by the final UPDATE only: a refusal returns before any write, so a stale
--      preview or a concurrent Submit can never leave "time stored, apply failed".
-- WHY a new function (not an overload, not an edit): an overload with a defaulted argument makes rpc('apply_sa_soundoff_correction', 4 args)
--   ambiguous and changes a live signature; editing the old function would make 4a's sql-arms (which slice 20261010100100) stop proving what is live.
-- DEPLOY: additive. The column is nullable, the plain function is NOT touched, nothing calls the new one until the code ships: safe to apply to prod
--   before the merge (the old app keeps working). SECURITY INVOKER (service_role has BYPASSRLS + table grants; definer would add nothing).
-- LOCKS: lock_timeout is set inside the DO block (a top-level SET LOCAL is a no-op when the file is applied statement by statement); the ALTERs
--   are metadata-only (nullable column without default; CHECK added NOT VALID then validated on an empty column).

-- BEGIN ADJUSTED
DO $col$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  ALTER TABLE public.sa_soundoff_corrections ADD COLUMN IF NOT EXISTS reviewer_proposed_at timestamptz;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.sa_soundoff_corrections'::regclass AND conname = 'sa_soundoff_corrections_reviewer_time_decided') THEN
    ALTER TABLE public.sa_soundoff_corrections
      ADD CONSTRAINT sa_soundoff_corrections_reviewer_time_decided
      CHECK (reviewer_proposed_at IS NULL
             OR (proposed_at IS NOT NULL AND status IN ('applied', 'reverted') AND decided_by IS NOT NULL AND decided_at IS NOT NULL)) NOT VALID;
  END IF;
  -- a re-run after a half-applied attempt (constraint added, validation lost) still validates it; the postcondition below refuses an unvalidated one
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conrelid = 'public.sa_soundoff_corrections'::regclass AND conname = 'sa_soundoff_corrections_reviewer_time_decided' AND NOT convalidated) THEN
    ALTER TABLE public.sa_soundoff_corrections VALIDATE CONSTRAINT sa_soundoff_corrections_reviewer_time_decided;
  END IF;
END $col$;

COMMENT ON COLUMN public.sa_soundoff_corrections.reviewer_proposed_at IS
  'The instant a reviewer applied when it differs from proposed_at (what the SA asked for). NULL = applied as asked. Written only by apply_sa_soundoff_correction_adjusted.';

CREATE OR REPLACE FUNCTION public.apply_sa_soundoff_correction_adjusted(
  p_correction_id       uuid,
  p_actor               uuid,
  p_expected_fingerprint text,
  p_decision_note       text,
  p_reviewer_proposed_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_c      public.sa_soundoff_corrections%ROWTYPE;
  v_t      public.sa_soundoffs%ROWTYPE;
  v_t2     public.sa_soundoffs%ROWTYPE;
  v_sa     uuid;
  v_ts     timestamptz[];
  v_codes  text[];
  v_actor  text;
  v_new    uuid;
  v_tms    timestamptz;
  v_pms    timestamptz;
  v_before jsonb := '[]'::jsonb;
  v_after  jsonb := '[]'::jsonb;
  v_win    jsonb;
  v_cname  text;
  v_rev    timestamptz;
BEGIN
  IF p_actor IS NULL OR p_expected_fingerprint IS NULL OR p_reviewer_proposed_at IS NULL THEN
    RAISE EXCEPTION 'apply_sa_soundoff_correction_adjusted: actor, fingerprint and reviewer time are required' USING ERRCODE = '22023';
  END IF;

  SELECT c.sa_id INTO v_sa FROM public.sa_soundoff_corrections c WHERE c.id = p_correction_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;

  -- 1) per-SA serialization point (shared with submit_sa_payroll_dmc)
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  -- 2) option_list BEFORE any sa_soundoffs row lock (see header)
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));

  SELECT c.* INTO v_c FROM public.sa_soundoff_corrections c WHERE c.id = p_correction_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;   -- deleted while we waited for the locks
  -- the per-SA lock key came from the pre-lock read: if the correction moved to another SA while we waited, we hold the wrong key
  IF v_c.sa_id IS DISTINCT FROM v_sa THEN RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing'); END IF;
  IF v_c.status IS DISTINCT FROM 'requested' THEN RETURN jsonb_build_object('status', 'not_requested'); END IF;

  -- p_actor must be an admin-tier profile and not the SA's own record (shared with revert and Trash)
  v_actor := public.sa_correction_actor_status(p_actor, v_c.sa_id);
  IF v_actor IS DISTINCT FROM 'ok' THEN RETURN jsonb_build_object('status', v_actor); END IF;

  -- ---- the ONLY differences from apply_sa_soundoff_correction (the parity test pins this list) ----
  -- Only the three time kinds carry a proposed_at, so only they have a time to adjust.
  IF v_c.proposed_at IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'no_time_to_adjust'); END IF;
  v_rev := date_trunc('milliseconds', p_reviewer_proposed_at);
  -- the same instant the SA asked for (at the millisecond the app compares at) is NOT an adjustment: behave exactly like the plain apply
  IF v_rev = date_trunc('milliseconds', v_c.proposed_at) THEN v_rev := NULL; END IF;
  IF v_rev IS NOT NULL AND (p_decision_note IS NULL OR btrim(p_decision_note) = '') THEN
    RETURN jsonb_build_object('status', 'invalid', 'detail', 'note_required');
  END IF;
  -- From here on v_c.proposed_at IS the instant to apply (windows, lock set, fingerprint, shape, clash and the write all read it).
  -- It is a local copy: the stored proposed_at (what the SA asked for) is never overwritten.
  IF v_rev IS NOT NULL THEN v_c.proposed_at := v_rev; END IF;

  SELECT s.* INTO v_t FROM public.sa_soundoffs s WHERE s.id = v_c.soundoff_id;
  IF NOT FOUND OR v_t.sa_id IS DISTINCT FROM v_c.sa_id THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing');
  END IF;
  -- submitted_at only changes through these RPCs (guard trigger + this lock), so v_ts is stable.
  v_ts := ARRAY[v_t.submitted_at] || CASE WHEN v_c.proposed_at IS NULL THEN ARRAY[]::timestamptz[] ELSE ARRAY[v_c.proposed_at] END;

  -- 3) the SA's rows in every affected window AND the target, ONE id-ordered lock set. A target in a period with no SA
  --    window is not covered by the window predicate, so it is named by id inside the same ORDER BY s.id (a separate
  --    later lock on it would break the id order the other writers rely on).
  PERFORM 1 FROM public.sa_soundoffs s
   WHERE (s.sa_id = v_c.sa_id
          AND EXISTS (SELECT 1 FROM public.sa_correction_windows(v_ts) w WHERE s.submitted_at >= w.lo AND s.submitted_at < w.hi))
      OR s.id = v_c.soundoff_id
   ORDER BY s.id FOR UPDATE;

  -- re-read the target now that its row is locked: without the lock above the snapshot check below would be a
  -- lost-update window (the first read, before the locks, only chose the windows).
  SELECT s.* INTO v_t FROM public.sa_soundoffs s WHERE s.id = v_c.soundoff_id;
  IF NOT FOUND OR v_t.sa_id IS DISTINCT FROM v_c.sa_id THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'target_missing');
  END IF;

  IF public.sa_soundoff_fingerprint(v_c.sa_id, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;
  IF v_t.deleted_at IS NOT NULL OR public.sa_soundoff_image_ms(v_t) IS DISTINCT FROM v_c.target_snapshot THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'target changed');
  END IF;

  -- 4) settled DMC in any affected window (all twins): submitted OR decided
  v_codes := public.sa_correction_settled_periods(v_c.sa_id, v_ts);
  IF v_codes IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'submitted_window', 'periods', to_jsonb(v_codes));
  END IF;

  -- 5) defence in depth: the app validated; the commit point re-checks the shape (at the millisecond
  --    precision JS compares at). The engine pairs a Start with an End when `end - start <= 24h`.
  v_tms := date_trunc('milliseconds', v_t.submitted_at);
  v_pms := date_trunc('milliseconds', v_c.proposed_at);   -- NULL for kinds without a time
  IF v_c.proposed_at IS NOT NULL AND v_c.proposed_at > now() THEN
    RETURN jsonb_build_object('status', 'invalid', 'detail', 'time_in_future');
  END IF;
  IF (v_c.kind = 'add_end'      AND NOT (v_t.type = 'start' AND v_pms >  v_tms AND v_pms <= v_tms + interval '24 hours'))
  OR (v_c.kind = 'add_start'    AND NOT (v_t.type = 'end'   AND v_pms <  v_tms AND v_pms >= v_tms - interval '24 hours'))
  OR (v_c.kind = 'mark_day_off' AND v_t.type <> 'start')
  OR (v_c.kind = 'correct_time' AND (v_pms = v_tms OR abs(extract(epoch FROM (v_pms - v_tms))) > 48 * 3600)) THEN
    RETURN jsonb_build_object('status', 'invalid', 'detail', 'shape');
  END IF;
  IF v_c.proposed_at IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.sa_soundoffs s
       WHERE s.sa_id = v_c.sa_id AND s.deleted_at IS NULL AND s.id <> v_t.id
         AND date_trunc('milliseconds', s.submitted_at) = v_pms) THEN
    RETURN jsonb_build_object('status', 'time_clash');
  END IF;

  -- 6) apply (sub-transaction: a one-day-off clash rolls back only these statements)
  BEGIN
    IF v_c.kind = 'correct_time' THEN
      v_before := jsonb_build_array(public.sa_soundoff_image(v_t));
      UPDATE public.sa_soundoffs SET submitted_at = v_c.proposed_at, updated_at = now(), last_edited_by = p_actor WHERE id = v_t.id;
    ELSIF v_c.kind IN ('add_end', 'add_start') THEN
      v_new := gen_random_uuid();
      INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, type, shift, submitted_at, created_by_correction_id)
      VALUES (v_new, v_c.sa_id, p_actor, 'on_duty', CASE WHEN v_c.kind = 'add_end' THEN 'end' ELSE 'start' END, v_t.shift, v_c.proposed_at, v_c.id);
    ELSIF v_c.kind = 'mark_day_off' THEN
      v_before := jsonb_build_array(public.sa_soundoff_image(v_t));
      UPDATE public.sa_soundoffs SET type = 'day_off', status = 'day_off', shift = NULL, updated_at = now(), last_edited_by = p_actor WHERE id = v_t.id;
    ELSIF v_c.kind = 'trash' THEN
      v_before := jsonb_build_array(public.sa_soundoff_image(v_t));
      UPDATE public.sa_soundoffs SET deleted_at = now(), deleted_by = p_actor, updated_at = now(), last_edited_by = p_actor WHERE id = v_t.id;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname = 'sa_soundoffs_one_day_off_per_pht_day' THEN
      RETURN jsonb_build_object('status', 'day_off_conflict');
    END IF;
    RAISE;
  END;

  IF v_new IS NOT NULL THEN
    SELECT s.* INTO v_t2 FROM public.sa_soundoffs s WHERE s.id = v_new;
  ELSE
    SELECT s.* INTO v_t2 FROM public.sa_soundoffs s WHERE s.id = v_t.id;
  END IF;
  v_after := jsonb_build_array(public.sa_soundoff_image(v_t2));

  UPDATE public.sa_soundoff_corrections
     SET status = 'applied', decided_by = p_actor, decided_at = now(), decision_note = p_decision_note,
         before = v_before, after = v_after, created_soundoff_id = v_new, reviewer_proposed_at = v_rev
   WHERE id = v_c.id;

  SELECT coalesce(jsonb_agg(jsonb_build_object('start', w.start_date, 'end', w.end_date) ORDER BY w.start_date), '[]'::jsonb)
    INTO v_win FROM public.sa_correction_windows(v_ts) w;
  RETURN jsonb_build_object('status', 'applied', 'windows', v_win, 'created_soundoff_id', v_new, 'adjusted', v_rev IS NOT NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_sa_soundoff_correction_adjusted(uuid, uuid, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sa_soundoff_correction_adjusted(uuid, uuid, text, text, timestamptz) TO service_role;

-- Postcondition (house pattern: accumulate, raise once). Reads the catalog, not the repo.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sig    text   := 'public.apply_sa_soundoff_correction_adjusted(uuid, uuid, text, text, timestamptz)';
  v_oid    oid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.sa_soundoff_corrections'::regclass AND a.attname = 'reviewer_proposed_at'
                    AND NOT a.attisdropped AND a.atttypid = 'timestamptz'::regtype AND NOT a.attnotnull) THEN
    problems := problems || 'reviewer_proposed_at is missing, not timestamptz, or NOT NULL'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'public.sa_soundoff_corrections'::regclass AND c.conname = 'sa_soundoff_corrections_reviewer_time_decided'
                    AND c.contype = 'c' AND c.convalidated) THEN
    problems := problems || 'sa_soundoff_corrections_reviewer_time_decided is missing or not validated'::text;
  END IF;
  v_oid := to_regprocedure(v_sig);
  IF v_oid IS NULL THEN
    problems := problems || format('%s does not exist', v_sig);
  ELSE
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_oid) THEN problems := problems || format('%s is SECURITY DEFINER', v_sig); END IF;
    IF NOT coalesce((SELECT p.proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc p WHERE p.oid = v_oid), false) THEN
      problems := problems || format('%s does not pin search_path', v_sig);
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN problems := problems || format('service_role cannot EXECUTE %s', v_sig); END IF;
    IF has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN problems := problems || format('authenticated can EXECUTE %s', v_sig); END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN problems := problems || format('anon can EXECUTE %s', v_sig); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      problems := problems || format('PUBLIC can EXECUTE %s', v_sig);
    END IF;
  END IF;
  IF to_regprocedure('public.apply_sa_soundoff_correction(uuid, uuid, text, text)') IS NULL THEN
    problems := problems || 'the plain apply_sa_soundoff_correction(uuid, uuid, text, text) is gone'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_correction_reviewer_time postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END ADJUSTED
