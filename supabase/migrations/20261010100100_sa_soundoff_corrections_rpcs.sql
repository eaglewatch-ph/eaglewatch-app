-- supabase/migrations/20261010100100_sa_soundoff_corrections_rpcs.sql
--
-- SA payroll PR 4a (B of 2): the commit points for sound-off corrections.
-- Service-role only, called by the admin server action AFTER its gate and strict
-- preview. They take the per-SA advisory lock that submit_sa_payroll_dmc
-- (20261003100000, line 104) also takes — ordinary writers never do, so it cannot
-- deadlock with them — then the shared 'option_list' lock BEFORE any sa_soundoffs
-- row lock (sa_soundoffs has a statement-level BEFORE INSERT/UPDATE OF cities
-- trigger that takes it, and option_list_rename takes it exclusively then updates
-- sa_soundoffs rows: taking it late would be a lock inversion), then the rows in
-- id order.
-- revert_sa_soundoff_correction takes the same order minus option_list: it only UPDATEs
-- existing rows (never INSERTs, never touches cities), so it never waits for that lock.
-- Both lock the target / created row INSIDE the id-ordered set, never separately.
-- Known, deliberately NOT automated: apply vs a Trash "Permanent Purge" of the same sound-off (Decision 9: the purge
-- cascades to the correction row, ON DELETE CASCADE). The purge locks the target row and then the cascaded correction
-- row; apply holds the correction row and then wants the target — opposite orders, so the two can deadlock. Postgres
-- detects it and aborts ONE side with SQLSTATE 40P01 (which side is not deterministic, so no arm proves it, like the
-- Trash-chunk case). Outcome: if apply is the victim it has written nothing (everything it does is inside its own
-- transaction); if the purge is the victim the purge fails and can be retried. Nothing is left half-done either way.
-- SECURITY INVOKER on purpose (see PR 4a plan, decision 1): service_role has
-- BYPASSRLS and table grants; definer would add nothing.
--
-- Shared helpers (one copy of each rule; the revert RPC and the Trash guard call
-- them too, so the three paths cannot drift):
--   sa_correction_windows         which SA payroll windows an instant set touches
--   sa_soundoff_fingerprint       hash of the SA's rows in those windows (TS twin:
--                                 lib/sa-payroll/corrections/fingerprint.ts)
--   sa_soundoff_image(_ms)        row images for before/after and target_snapshot
--   sa_correction_settled_periods settled DMC in any affected window (twin predicate
--                                 of submit_sa_payroll_dmc, matched by window)
--   sa_correction_actor_status    admin-tier actor, never the SA's own record
-- Time precision: JS Date.parse works in milliseconds, Postgres in microseconds.
-- Every comparison and hash that the TS side repeats is made at millisecond
-- precision here (date_trunc('milliseconds', ...)), and ids sort as C-collated text.

-- BEGIN RPCS
CREATE OR REPLACE FUNCTION public.sa_correction_windows(p_ts timestamptz[])
RETURNS TABLE (start_date date, end_date date, lo timestamptz, hi timestamptz)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- SA periods are the 01/16 windows (lib/sa-payroll/periods.ts filterSaPeriods); twins collapse.
  -- Bounds are saFetchBounds in lib/sa-payroll/fetch-window.ts: [(start-1d)T00:00Z, (end+2d)T00:00Z).
  SELECT DISTINCT p.start_date, p.end_date,
         ((p.start_date - 1)::timestamp AT TIME ZONE 'UTC') AS lo,
         ((p.end_date + 2)::timestamp AT TIME ZONE 'UTC')   AS hi
  FROM public.payroll_periods p
  WHERE extract(day FROM p.start_date) IN (1, 16)
    AND EXISTS (
      SELECT 1 FROM unnest(p_ts) t
      WHERE t >= ((p.start_date - 1)::timestamp AT TIME ZONE 'UTC')
        AND t <  ((p.end_date + 2)::timestamp AT TIME ZONE 'UTC'))
$$;

CREATE OR REPLACE FUNCTION public.sa_soundoff_fingerprint(p_sa_id uuid, p_ts timestamptz[])
RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- TS twin: lib/sa-payroll/corrections/fingerprint.ts soundoffFingerprint. Includes soft-deleted rows.
  -- Time = epoch milliseconds (floor), ids in C-collated text order (the TS sort is a code-unit compare).
  SELECT encode(sha256(convert_to(coalesce(string_agg(
           s.id::text || '|'
             || floor(extract(epoch FROM date_trunc('milliseconds', s.submitted_at)) * 1000)::bigint::text
             || '|' || s.type || '|' || coalesce(s.status, '') || '|' || CASE WHEN s.deleted_at IS NULL THEN '0' ELSE '1' END,
           E'\n' ORDER BY s.id::text COLLATE "C"), ''), 'UTF8')), 'hex')
  FROM public.sa_soundoffs s
  WHERE s.sa_id = p_sa_id
    AND EXISTS (SELECT 1 FROM public.sa_correction_windows(p_ts) w WHERE s.submitted_at >= w.lo AND s.submitted_at < w.hi)
$$;

CREATE OR REPLACE FUNCTION public.sa_soundoff_image(s public.sa_soundoffs)
RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', s.id,
    'submitted_at', to_char(s.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),   -- exact: revert restores microseconds
    'type', s.type, 'status', s.status, 'shift', s.shift, 'deleted', s.deleted_at IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION public.sa_soundoff_image_ms(s public.sa_soundoffs)
RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- ms ISO-Z, the format JS toISOString() writes: the app builds target_snapshot, the RPC compares.
  SELECT jsonb_build_object(
    'id', s.id,
    'submitted_at', to_char(date_trunc('milliseconds', s.submitted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'type', s.type, 'status', s.status, 'shift', s.shift, 'deleted', s.deleted_at IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION public.sa_correction_settled_periods(p_sa_id uuid, p_ts timestamptz[])
RETURNS text[]
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- Period codes of every SETTLED DMC of this SA in any window the instants touch; NULL when none.
  -- Matched by WINDOW (SA + start + end), never payroll_period_id alone: payroll_periods holds twin rows per
  -- window. "Settled" is the twin predicate of submit_sa_payroll_dmc (20261003100000): submitted OR decided.
  SELECT array_agg(DISTINCT coalesce(p.period_code, p.start_date::text))
  FROM public.sa_correction_windows(p_ts) w
  JOIN public.payroll_periods p ON p.start_date = w.start_date AND p.end_date = w.end_date
  JOIN public.sa_payroll_dmcs d ON d.payroll_period_id = p.id AND d.sa_id = p_sa_id
  WHERE d.submitted_at IS NOT NULL OR d.review_status <> 'pending'
$$;

CREATE OR REPLACE FUNCTION public.sa_correction_actor_status(p_actor uuid, p_sa_id uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
  -- 'ok' | 'forbidden' (no admin-tier role, inactive profile, or unknown actor) | 'own_record' (the actor is the SA's own login or a
  -- linked login). Requires an ACTIVE profile: stricter than ruling F16 (which left "active" to the app gate) on
  -- purpose, matching sa_client_heads (20261008150000) — a deactivated admin with a warm profile cookie must not decide.
  -- The three-role tier array is used instead of has_admin_tier_role(), which does not exist until
  -- the RLS programme's PR 1 lands; a follow-up may swap the literal for the helper.
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM public.profiles pr
                     WHERE pr.id = p_actor AND pr.status = 'active'
                       AND pr.roles && ARRAY['admin','super_admin','department_manager']::text[])
      THEN 'forbidden'
    WHEN EXISTS (SELECT 1 FROM public.employees e
                 WHERE e.id = p_sa_id AND (e.user_id = p_actor OR p_actor = ANY (e.linked_user_ids)))
      THEN 'own_record'
    ELSE 'ok'
  END
$$;

CREATE OR REPLACE FUNCTION public.apply_sa_soundoff_correction(
  p_correction_id       uuid,
  p_actor               uuid,
  p_expected_fingerprint text,
  p_decision_note       text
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
BEGIN
  IF p_actor IS NULL OR p_expected_fingerprint IS NULL THEN
    RAISE EXCEPTION 'apply_sa_soundoff_correction: actor and fingerprint are required' USING ERRCODE = '22023';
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
         before = v_before, after = v_after, created_soundoff_id = v_new
   WHERE id = v_c.id;

  SELECT coalesce(jsonb_agg(jsonb_build_object('start', w.start_date, 'end', w.end_date) ORDER BY w.start_date), '[]'::jsonb)
    INTO v_win FROM public.sa_correction_windows(v_ts) w;
  RETURN jsonb_build_object('status', 'applied', 'windows', v_win, 'created_soundoff_id', v_new);
END;
$$;

CREATE OR REPLACE FUNCTION public.revert_sa_soundoff_correction(
  p_correction_id        uuid,
  p_actor                uuid,
  p_expected_fingerprint text,
  p_reason               text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_c     public.sa_soundoff_corrections%ROWTYPE;
  v_sa    uuid;
  v_actor text;
  v_imgs  jsonb;
  v_ids   uuid[];
  v_ts    timestamptz[];
  v_bad   uuid[] := ARRAY[]::uuid[];
  v_codes text[];
  v_win   jsonb;
  v_cname text;
  e       jsonb;
BEGIN
  IF p_actor IS NULL OR p_expected_fingerprint IS NULL THEN
    RAISE EXCEPTION 'revert_sa_soundoff_correction: actor and fingerprint are required' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR char_length(btrim(p_reason)) = 0 OR char_length(p_reason) > 500 THEN
    RAISE EXCEPTION 'revert_sa_soundoff_correction: revert reason is required (1-500 chars)' USING ERRCODE = '22023';
  END IF;

  SELECT c.sa_id INTO v_sa FROM public.sa_soundoff_corrections c WHERE c.id = p_correction_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;

  -- 1) per-SA serialization point (shared with submit_sa_payroll_dmc and apply).
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  -- 2) NO option_list lock here, unlike apply: option_list is taken shared only by writers that INSERT or UPDATE OF cities
  --    on sa_soundoffs (the statement trigger), and revert only ever UPDATEs time/type/status/shift/deleted_* of existing
  --    rows. Revert never takes (or waits for) the option_list lock, so it cannot INVERT against option_list_rename on that lock. A row-order
  --    cycle with a rename that updates the same SA's rows can still end in 40P01: Postgres detects it, aborts one side, nothing is written
  --    by revert, and the app retries once.

  SELECT c.* INTO v_c FROM public.sa_soundoff_corrections c WHERE c.id = p_correction_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;   -- deleted while we waited for the locks
  -- the per-SA key came from the pre-lock read: if the correction moved to another SA while we waited, we hold the wrong key
  IF v_c.sa_id IS DISTINCT FROM v_sa THEN RETURN jsonb_build_object('status', 'conflict', 'detail', 'correction moved'); END IF;
  IF v_c.status IS DISTINCT FROM 'applied' THEN RETURN jsonb_build_object('status', 'not_applied'); END IF;

  v_actor := public.sa_correction_actor_status(p_actor, v_c.sa_id);
  IF v_actor IS DISTINCT FROM 'ok' THEN RETURN jsonb_build_object('status', v_actor); END IF;

  -- Rows this correction named (changed or created) and every instant it touched. For add_end / add_start the images name
  -- only the created row, so the TARGET's instant (from its request snapshot) is added: revert must look at the same windows
  -- apply did, and the target can sit in a window the created row does not. The other kinds already carry the target's
  -- instants in their before/after images.
  v_imgs := coalesce(v_c.before, '[]'::jsonb) || coalesce(v_c.after, '[]'::jsonb);
  v_ids  := ARRAY(SELECT DISTINCT (j.value->>'id')::uuid FROM jsonb_array_elements(v_imgs) j);
  v_ts   := ARRAY(SELECT (j.value->>'submitted_at')::timestamptz
                    FROM jsonb_array_elements(v_imgs || CASE WHEN v_c.kind IN ('add_end', 'add_start')
                                                             THEN jsonb_build_array(v_c.target_snapshot) ELSE '[]'::jsonb END) j);

  -- 3) the SA's rows in every affected window, the rows the images name and the target: ONE id-ordered lock set
  --    (the same ORDER BY s.id as apply; a separate later lock on the created row or the target would break the order).
  PERFORM 1 FROM public.sa_soundoffs s
   WHERE (s.sa_id = v_c.sa_id
          AND EXISTS (SELECT 1 FROM public.sa_correction_windows(v_ts) w WHERE s.submitted_at >= w.lo AND s.submitted_at < w.hi))
      OR s.id = ANY (v_ids)
      OR s.id = v_c.soundoff_id
   ORDER BY s.id FOR UPDATE;

  -- Reverse order only (ruling F8: BEFORE rows_changed, it is the more specific refusal): a LATER applied correction
  -- on any row this one named blocks it, and so does a later add_* whose target is one of those rows.
  -- decided_at is the apply transaction's now(), yet it still orders correctly: a later correction's fingerprint is computed
  -- after the earlier one committed, so its own transaction (and now()) starts later. A NULL decided_at on either side
  -- (never written by apply) fails CLOSED: the comparison becomes true, i.e. "later", and the revert is refused.
  IF EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c2
              WHERE c2.id <> v_c.id AND c2.status = 'applied' AND coalesce(c2.decided_at >= v_c.decided_at, true)
                AND c2.soundoff_id = ANY (v_ids)) THEN
    RETURN jsonb_build_object('status', 'later_correction');
  END IF;

  -- Every row the correction touched must still equal its recorded AFTER image (exact, microseconds included) and
  -- still belong to this SA. add_* leaves its target unchanged, so the target is held to its request snapshot.
  FOR e IN SELECT j.value FROM jsonb_array_elements(coalesce(v_c.after, '[]'::jsonb)) j LOOP
    IF NOT EXISTS (SELECT 1 FROM public.sa_soundoffs s
                    WHERE s.id = (e->>'id')::uuid AND s.sa_id = v_c.sa_id AND public.sa_soundoff_image(s) = e) THEN
      v_bad := v_bad || (e->>'id')::uuid;
    END IF;
  END LOOP;
  IF v_c.kind IN ('add_end', 'add_start') AND NOT EXISTS (
       SELECT 1 FROM public.sa_soundoffs s
        WHERE s.id = v_c.soundoff_id AND s.sa_id = v_c.sa_id AND public.sa_soundoff_image_ms(s) = v_c.target_snapshot) THEN
    v_bad := v_bad || v_c.soundoff_id;
  END IF;
  -- the rows the restore will WRITE (before images) must be this SA's too; apply records the same row in before and after,
  -- so a before image naming anything else means the record was tampered with
  FOR e IN SELECT j.value FROM jsonb_array_elements(coalesce(v_c.before, '[]'::jsonb)) j LOOP
    IF NOT EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = (e->>'id')::uuid AND s.sa_id = v_c.sa_id) THEN
      v_bad := v_bad || (e->>'id')::uuid;
    END IF;
  END LOOP;
  -- the row the revert is about to soft-delete is the row the after image names: for add_end / add_start created_soundoff_id
  -- must BE that created row, for every other kind it must be NULL. Anything else (another SA's row, or a correct_time
  -- correction forged to point at its own target, which would soft-delete it) is refused before any write.
  IF v_c.kind IN ('add_end', 'add_start') THEN
    IF v_c.created_soundoff_id IS DISTINCT FROM (v_c.after->0->>'id')::uuid THEN
      v_bad := v_bad || coalesce(v_c.created_soundoff_id, (v_c.after->0->>'id')::uuid);
    END IF;
  ELSIF v_c.created_soundoff_id IS NOT NULL THEN
    v_bad := v_bad || v_c.created_soundoff_id;
  END IF;
  IF array_length(v_bad, 1) > 0 THEN
    -- each id once, in first-seen order (several checks can name the same row)
    RETURN jsonb_build_object('status', 'rows_changed',
      'ids', to_jsonb(ARRAY(SELECT t.x FROM unnest(v_bad) WITH ORDINALITY t(x, o) GROUP BY t.x ORDER BY min(t.o))));
  END IF;

  IF public.sa_soundoff_fingerprint(v_c.sa_id, v_ts) IS DISTINCT FROM p_expected_fingerprint THEN
    RETURN jsonb_build_object('status', 'conflict', 'detail', 'sound-offs changed');
  END IF;

  -- a settled DMC (submitted OR decided, any twin) in any window this correction touched
  v_codes := public.sa_correction_settled_periods(v_c.sa_id, v_ts);
  IF v_codes IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'submitted_window', 'periods', to_jsonb(v_codes));
  END IF;

  -- restore (sub-transaction: a one-day-off clash rolls back only these statements)
  BEGIN
    FOR e IN SELECT j.value FROM jsonb_array_elements(coalesce(v_c.before, '[]'::jsonb)) j LOOP
      UPDATE public.sa_soundoffs s
         SET submitted_at = (e->>'submitted_at')::timestamptz,
             type = e->>'type', status = e->>'status', shift = e->>'shift',
             deleted_at = CASE WHEN (e->>'deleted')::boolean THEN coalesce(s.deleted_at, now()) ELSE NULL END,
             deleted_by = CASE WHEN (e->>'deleted')::boolean THEN coalesce(s.deleted_by, p_actor) ELSE NULL END,
             updated_at = now(), last_edited_by = p_actor
       WHERE s.id = (e->>'id')::uuid AND s.sa_id = v_c.sa_id;
    END LOOP;
    -- a row the correction CREATED is soft-deleted, never hard-deleted
    IF v_c.created_soundoff_id IS NOT NULL THEN
      UPDATE public.sa_soundoffs
         SET deleted_at = now(), deleted_by = p_actor, updated_at = now(), last_edited_by = p_actor
       WHERE id = v_c.created_soundoff_id AND sa_id = v_c.sa_id AND deleted_at IS NULL;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname = 'sa_soundoffs_one_day_off_per_pht_day' THEN
      RETURN jsonb_build_object('status', 'day_off_conflict');
    END IF;
    RAISE;
  END;

  -- the CHECK on the table binds status = 'reverted' to reverted_at: all three stamps in ONE update
  UPDATE public.sa_soundoff_corrections
     SET status = 'reverted', reverted_by = p_actor, reverted_at = now(), revert_reason = p_reason
   WHERE id = v_c.id;

  SELECT coalesce(jsonb_agg(jsonb_build_object('start', w.start_date, 'end', w.end_date) ORDER BY w.start_date), '[]'::jsonb)
    INTO v_win FROM public.sa_correction_windows(v_ts) w;
  RETURN jsonb_build_object('status', 'reverted', 'windows', v_win);
END;
$$;

REVOKE ALL ON FUNCTION public.sa_correction_windows(timestamptz[])                   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sa_soundoff_fingerprint(uuid, timestamptz[])           FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sa_soundoff_image(public.sa_soundoffs)                 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sa_soundoff_image_ms(public.sa_soundoffs)              FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sa_correction_settled_periods(uuid, timestamptz[])     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sa_correction_actor_status(uuid, uuid)                 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_sa_soundoff_correction(uuid, uuid, text, text)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revert_sa_soundoff_correction(uuid, uuid, text, text)  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_correction_windows(timestamptz[])                TO service_role;
GRANT EXECUTE ON FUNCTION public.sa_soundoff_fingerprint(uuid, timestamptz[])        TO service_role;
GRANT EXECUTE ON FUNCTION public.sa_soundoff_image(public.sa_soundoffs)              TO service_role;
GRANT EXECUTE ON FUNCTION public.sa_soundoff_image_ms(public.sa_soundoffs)           TO service_role;
GRANT EXECUTE ON FUNCTION public.sa_correction_settled_periods(uuid, timestamptz[])  TO service_role;
GRANT EXECUTE ON FUNCTION public.sa_correction_actor_status(uuid, uuid)              TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_sa_soundoff_correction(uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.revert_sa_soundoff_correction(uuid, uuid, text, text) TO service_role;
-- Postcondition (house pattern: accumulate, raise once). Reads the catalog, not the repo.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sigs   text[] := ARRAY[
    'public.sa_correction_windows(timestamptz[])',
    'public.sa_soundoff_fingerprint(uuid, timestamptz[])',
    'public.sa_soundoff_image(public.sa_soundoffs)',
    'public.sa_soundoff_image_ms(public.sa_soundoffs)',
    'public.sa_correction_settled_periods(uuid, timestamptz[])',
    'public.sa_correction_actor_status(uuid, uuid)',
    'public.apply_sa_soundoff_correction(uuid, uuid, text, text)',
    'public.revert_sa_soundoff_correction(uuid, uuid, text, text)'];
  v_sig    text;
  v_oid    oid;
BEGIN
  FOREACH v_sig IN ARRAY v_sigs LOOP
    v_oid := to_regprocedure(v_sig);
    IF v_oid IS NULL THEN
      problems := problems || format('%s does not exist', v_sig);
      CONTINUE;
    END IF;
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
  END LOOP;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoff_corrections_rpcs postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END RPCS
