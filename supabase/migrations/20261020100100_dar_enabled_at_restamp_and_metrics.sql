-- 20261020100100_dar_enabled_at_restamp_and_metrics.sql
-- "Days without DAR" column, task 2.
--
-- 1) apply_post_proposal: an OFF -> ON approval re-stamps dar_enabled_at and dar_enabled_by_user_id. The body is the
--    20260915100100_post_proposal_rpcs.sql body restated verbatim except that one UPDATE (every SET, grant and the privilege
--    assertion are kept). Bulk approval calls this same function, so it needs no SQL change.
--    Applying note: diff the live prosrc against the 20260915100100 body BEFORE applying, so nothing newer is overwritten.
-- 2) dar_dashboard_metrics: (a) eligibility starts on the PHT date of dar_enabled_at (the old d.dar_enabled_at::date used the
--    session time zone); (b) a day also counts as escalated when a dar_entries row for it carries escalation_fired_at (the
--    sweeper stamps that on the row and writes no dar_escalations row for a drafted-but-missed day). SECURITY INVOKER is kept
--    (it is the invoker precedent for get_inspection_compliance). The replacement carries every later change inline:
--    search_path (20260601140000), anon revoked (20260916123000), and PUBLIC revoked (the 20260529010600 grant never was).

CREATE OR REPLACE FUNCTION public.apply_post_proposal(p_proposal_id uuid, p_reviewer uuid, p_enable_dar boolean DEFAULT true)
RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  p          public.detachment_post_proposals%ROWTYPE;
  it         public.detachment_post_proposal_items%ROWTYPE;
  v_live     public.detachment_posts%ROWTYPE;
  v_ids      uuid[] := '{}';
  v_next     int;
  v_area     uuid;
  v_dow      text;
  v_shift    text;
  v_before   int; v_after int; v_auth int;
  v_sample   date;
BEGIN
  SELECT * INTO p FROM public.detachment_post_proposals WHERE id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal % not found', p_proposal_id; END IF;
  IF p.template_name IS NOT NULL THEN RAISE EXCEPTION 'proposal % is a template', p_proposal_id; END IF;
  IF p.status <> 'submitted' THEN RAISE EXCEPTION 'proposal % is % (expected submitted)', p_proposal_id, p.status; END IF;

  -- Serialize every approval for this detachment. The row lock below is necessary but NOT
  -- sufficient: FOR UPDATE locks only rows that exist, so a detachment with ZERO live posts
  -- (Eton Centris approving its first 134 creates — the headline case for this feature) locks
  -- nothing at all, and a concurrent direct edit to detachment_posts could land between the gate
  -- and the INSERTs, pushing the combined total past IDOF with neither writer noticing. The
  -- advisory lock closes that window; same shape as the UIR-ref and owner-announcement RPCs.
  PERFORM pg_advisory_xact_lock(hashtext('post_proposal_apply:' || p.detachment_id::text));

  -- Lock the live post table for this detachment: the gate below reads it and the
  -- optimistic-lock check must not race a concurrent admin edit.
  PERFORM 1 FROM public.detachment_posts WHERE detachment_id = p.detachment_id FOR UPDATE;

  -- ---- 4a validation (mirror of lib/post-proposals/validate.ts) ----
  FOR it IN SELECT * FROM public.detachment_post_proposal_items WHERE proposal_id = p.id LOOP
    IF it.op <> 'create' THEN
      SELECT * INTO v_live FROM public.detachment_posts WHERE id = it.post_id;
      IF NOT FOUND OR v_live.detachment_id <> p.detachment_id THEN
        RAISE EXCEPTION 'item % references a post outside this detachment', it.id;
      END IF;
      IF it.expected_updated_at IS NOT NULL AND v_live.updated_at <> it.expected_updated_at THEN
        -- EWT01, NOT 40001. The plan's text raised serialization_failure here on the theory that
        -- PostgREST does not retry a DEFINER raise. It does: the security context of the function
        -- has no bearing on how the SQLSTATE propagates, and 40001 is the code that tells every
        -- layer above "transient, retry me". dar_save_entry_locked raised exactly this from exactly
        -- this kind of optimistic lock and eleven PostgREST backends re-issued it ~9/sec for SIX
        -- DAYS after the browsers were gone — 98.5% of all transactions on the database rolled back
        -- (see 20260911090000_dar_save_entry_conflict_without_rollback.sql). Only the serialization
        -- class loops; EWT01 is the house code for "business rule, do not retry" (20260818170000).
        RAISE EXCEPTION 'post % was edited after the proposal was captured (optimistic lock)', v_live.post_code
          USING ERRCODE = 'EWT01';   -- caller maps to "Refresh and re-capture"
      END IF;
    END IF;
    IF it.op = 'deactivate' AND COALESCE(btrim(it.note), '') = '' THEN
      -- v_live is populated above for every non-create op, so name the post the way the next
      -- line does rather than showing an admin a raw uuid they cannot act on.
      RAISE EXCEPTION 'deactivating % needs a reason', v_live.post_code;
    END IF;
    IF it.op = 'create' AND COALESCE(array_length(it.days_active, 1), 0) = 0 THEN
      RAISE EXCEPTION 'post % has no active days', it.post_code;
    END IF;
  END LOOP;

  -- Hours-affecting changes need a linked IDOF (owner decision; provenance only).
  -- This MUST stay identical to `hoursChanged` in lib/post-proposals/gate.ts, or the review panel
  -- shows the admin a verdict this function then contradicts. The plan's original form guarded the
  -- whole test behind v_windows ("some item carries a non-null ds_start/ns_start"), which a window
  -- CLEAR (ds_start -> null) can never satisfy — so an update that removed a post's duty window
  -- applied with no IDOF, while the editor demanded one. Clearing a window is a duty-hour change.
  -- The per-op split below is load-bearing: the create arm must test the item's own windows rather
  -- than matching every create, or Eton's 134 window-less seeded posts would each demand an IDOF.
  IF p.idof_entry_id IS NULL AND EXISTS (
       SELECT 1 FROM public.detachment_post_proposal_items i
       LEFT JOIN public.detachment_posts d ON d.id = i.post_id
       WHERE i.proposal_id = p.id
         AND ( (i.op = 'create'
                AND (i.ds_start IS NOT NULL OR i.ds_end IS NOT NULL
                     OR i.ns_start IS NOT NULL OR i.ns_end IS NOT NULL))
            OR (i.op = 'update'
                AND (i.ds_start IS DISTINCT FROM d.ds_start OR i.ds_end IS DISTINCT FROM d.ds_end
                     OR i.ns_start IS DISTINCT FROM d.ns_start OR i.ns_end IS DISTINCT FROM d.ns_end)) )) THEN
    RAISE EXCEPTION 'duty-hour changes need an IDOF linked before approval';
  END IF;

  -- ---- 4b delta gate, per (shift, weekday): block only a RAISED cell that ends over IDOF permanent ----
  FOREACH v_shift IN ARRAY ARRAY['DS','NS'] LOOP
    FOR v_dow IN SELECT unnest(ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday']) LOOP
      SELECT count(*) INTO v_before FROM public.detachment_posts d
       WHERE d.detachment_id = p.detachment_id AND d.is_active AND d.post_type = 'permanent'
         AND v_dow = ANY (d.days_active) AND d.shift_filter IN (v_shift, 'BOTH');
      SELECT count(*) INTO v_after FROM public.post_proposal_after_table(p.id) a
       WHERE a.is_active AND a.post_type = 'permanent'
         AND v_dow = ANY (a.days_active) AND a.shift_filter IN (v_shift, 'BOTH');
      IF v_after > v_before THEN
        v_sample := public.next_date_for_dow(v_dow);
        v_auth := public.idof_authorized_permanent(p.detachment_id, v_sample, CASE v_shift WHEN 'DS' THEN 'day' ELSE 'night' END);
        IF v_after > v_auth THEN
          RAISE EXCEPTION '% %: % permanent posts vs % authorized by IDOF', initcap(left(v_dow,3)), v_shift, v_after, v_auth
            USING ERRCODE = 'P0001';
        END IF;
      END IF;
    END LOOP;
  END LOOP;

  -- ---- apply ----
  SELECT COALESCE(max(display_order), 0) INTO v_next FROM public.detachment_posts WHERE detachment_id = p.detachment_id;
  FOR it IN SELECT * FROM public.detachment_post_proposal_items WHERE proposal_id = p.id ORDER BY sort_order, created_at LOOP
    -- resolve / create the area (areas ARE inspection_quadrants; the sync trigger fills inspection_quadrant_posts)
    v_area := it.area_id;
    IF v_area IS NULL AND COALESCE(btrim(it.area_name), '') <> '' THEN
      SELECT id INTO v_area FROM public.inspection_quadrants
       WHERE detachment_id = p.detachment_id AND lower(name) = lower(btrim(it.area_name)) LIMIT 1;
      IF v_area IS NULL THEN
        INSERT INTO public.inspection_quadrants (detachment_id, name, sort_order)
        VALUES (p.detachment_id, btrim(it.area_name),
                (SELECT COALESCE(max(sort_order), 0) + 10 FROM public.inspection_quadrants WHERE detachment_id = p.detachment_id))
        RETURNING id INTO v_area;
      END IF;
    END IF;

    IF it.op = 'create' THEN
      v_next := v_next + 10;
      INSERT INTO public.detachment_posts (detachment_id, post_code, post_name, display_order, shift_filter, command_role,
                                           days_active, post_type, is_active, area_id, ds_start, ds_end, ns_start, ns_end)
      VALUES (p.detachment_id, btrim(it.post_code), btrim(it.post_name), v_next, it.shift_filter, it.command_role,
              it.days_active, it.post_type, true, v_area, it.ds_start, it.ds_end, it.ns_start, it.ns_end)
      RETURNING id INTO v_live.id;
      v_ids := v_ids || v_live.id;
    ELSIF it.op = 'update' THEN
      UPDATE public.detachment_posts SET
        post_code    = COALESCE(btrim(it.post_code), post_code),
        post_name    = COALESCE(btrim(it.post_name), post_name),
        shift_filter = COALESCE(it.shift_filter, shift_filter),
        command_role = it.command_role,                    -- null clears; the item always carries the full value
        days_active  = COALESCE(it.days_active, days_active),
        post_type    = COALESCE(it.post_type, post_type),
        area_id      = v_area,
        ds_start = it.ds_start, ds_end = it.ds_end, ns_start = it.ns_start, ns_end = it.ns_end
      WHERE id = it.post_id;
      v_ids := v_ids || it.post_id;
    ELSIF it.op = 'deactivate' THEN
      UPDATE public.detachment_posts SET is_active = false WHERE id = it.post_id;
      v_ids := v_ids || it.post_id;
    END IF;
  END LOOP;

  UPDATE public.detachment_post_proposals
     SET status = 'approved', reviewed_by = p_reviewer, reviewed_at = now(), applied_at = now(), enable_dar = p_enable_dar
   WHERE id = p.id;

  IF p_enable_dar THEN
    -- OFF -> ON is a new activation: re-stamp the "Active since" date and the enabler. The old
    -- COALESCE(dar_enabled_at, now()) kept a stamp from an earlier ON period, so the days-without
    -- rule and the metrics counted the whole OFF gap as missed days. Already-ON sites are skipped
    -- by the guard below and keep their stamp. Ownership of hours (dar_owns_hours_from) is set by
    -- detachments_dar_hours_guard on the same OFF -> ON edge, exactly as before.
    UPDATE public.detachments
       SET is_dar_enabled = true, dar_enabled_at = now(), dar_enabled_by_user_id = p_reviewer
     WHERE id = p.detachment_id AND NOT COALESCE(is_dar_enabled, false);
  END IF;
  RETURN v_ids;
END $$;

CREATE OR REPLACE FUNCTION public.dar_dashboard_metrics(
  p_date_from date,
  p_date_to date,
  p_det_ids uuid[]
) RETURNS TABLE (
  detachment_id uuid,
  days_with_mismatch int,
  on_time_submissions int,
  total_eligible_days int,
  completion_pct numeric
) LANGUAGE plpgsql STABLE
  SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH date_series AS (
    SELECT generate_series(p_date_from, p_date_to, interval '1 day')::date AS work_date
  ),
  eligible AS (
    SELECT
      d.id AS detachment_id,
      ds.work_date
    FROM public.detachments d
    CROSS JOIN date_series ds
    WHERE d.id = ANY(p_det_ids)
      AND d.is_dar_enabled = true
      AND (d.dar_enabled_at IS NULL OR ds.work_date >= (d.dar_enabled_at AT TIME ZONE 'Asia/Manila')::date)
      AND d.status IN ('operational', 'single_post')
  ),
  per_day AS (
    SELECT
      e.detachment_id,
      e.work_date,
      EXISTS (
        SELECT 1 FROM public.dar_entries de
        WHERE de.detachment_id = e.detachment_id
          AND de.work_date = e.work_date
          AND de.draft_or_submitted IN ('submitted','amended')
      ) AS submitted,
      EXISTS (
        SELECT 1 FROM public.dar_entries de
        WHERE de.detachment_id = e.detachment_id
          AND de.work_date = e.work_date
          AND de.draft_or_submitted IN ('submitted','amended')
          AND de.is_late = false
      ) AS on_time,
      (
        EXISTS (
          SELECT 1 FROM public.dar_escalations esc
          WHERE esc.detachment_id = e.detachment_id
            AND esc.work_date = e.work_date
        )
        OR EXISTS (
          SELECT 1 FROM public.dar_entries de
          WHERE de.detachment_id = e.detachment_id
            AND de.work_date = e.work_date
            AND de.escalation_fired_at IS NOT NULL
        )
      ) AS escalated
    FROM eligible e
  )
  SELECT
    p.detachment_id,
    COUNT(*) FILTER (WHERE p.escalated AND NOT p.submitted)::int  AS days_with_mismatch,
    COUNT(*) FILTER (WHERE p.on_time)::int                         AS on_time_submissions,
    COUNT(*)::int                                                  AS total_eligible_days,
    CASE WHEN COUNT(*) = 0 THEN 0::numeric
      ELSE ROUND((COUNT(*) FILTER (WHERE p.submitted))::numeric / COUNT(*) * 100, 1)
    END AS completion_pct
  FROM per_day p
  GROUP BY p.detachment_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.dar_dashboard_metrics(date, date, uuid[]) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.dar_dashboard_metrics(date, date, uuid[]) TO authenticated, service_role;

-- grants restated (a CREATE OR REPLACE keeps them, but the replacement must not depend on that)
REVOKE EXECUTE ON FUNCTION public.apply_post_proposal(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_post_proposal(uuid, uuid, boolean) TO service_role;

DO $$ BEGIN
  IF has_function_privilege('anon', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute')
     OR has_function_privilege('authenticated', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute')
     OR NOT has_function_privilege('service_role', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute') THEN
    RAISE EXCEPTION 'apply_post_proposal grants are wrong';
  END IF;
  IF has_function_privilege('anon', 'public.dar_dashboard_metrics(date, date, uuid[])', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.dar_dashboard_metrics(date, date, uuid[])', 'execute')
     OR NOT has_function_privilege('service_role', 'public.dar_dashboard_metrics(date, date, uuid[])', 'execute') THEN
    RAISE EXCEPTION 'dar_dashboard_metrics grants are wrong';
  END IF;
END $$;  -- replay-ok: pure privilege assertion, no prod rows involved
