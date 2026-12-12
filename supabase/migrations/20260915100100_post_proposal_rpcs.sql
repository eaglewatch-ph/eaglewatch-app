-- 20260915100100_post_proposal_rpcs.sql
-- Reachable ONLY via createAdminClient() from lib/post-proposals/actions.ts (gate requireAdminSectionEdit('clients')).
-- Body never reads auth.uid(): it is NULL under service_role.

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
    UPDATE public.detachments SET is_dar_enabled = true, dar_enabled_at = COALESCE(dar_enabled_at, now())
     WHERE id = p.detachment_id AND NOT COALESCE(is_dar_enabled, false);
  END IF;
  RETURN v_ids;
END $$;

CREATE OR REPLACE FUNCTION public.reject_post_proposal(p_proposal_id uuid, p_reviewer uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p public.detachment_post_proposals%ROWTYPE;
BEGIN
  IF COALESCE(btrim(p_reason), '') = '' THEN RAISE EXCEPTION 'a reject reason is required'; END IF;
  SELECT * INTO p FROM public.detachment_post_proposals WHERE id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal % not found', p_proposal_id; END IF;
  IF p.status <> 'submitted' THEN RAISE EXCEPTION 'proposal % is % (expected submitted)', p_proposal_id, p.status; END IF;
  UPDATE public.detachment_post_proposals
     SET status = 'rejected', reviewed_by = p_reviewer, reviewed_at = now(), reject_reason = btrim(p_reason)
   WHERE id = p.id;
END $$;

-- ---- helpers (INVOKER-safe SQL, STABLE) ----
-- The after-table: live active posts with the proposal's items applied. Used by the gate above and
-- by nothing else server-side (TS has its own copy in lib/post-proposals/apply-preview.ts — keep them in step).
CREATE OR REPLACE FUNCTION public.post_proposal_after_table(p_proposal_id uuid)
RETURNS TABLE (post_id uuid, is_active boolean, post_type text, shift_filter text, days_active text[])
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH p AS (SELECT detachment_id FROM public.detachment_post_proposals WHERE id = p_proposal_id),
  live AS (
    SELECT d.id, d.is_active, d.post_type, d.shift_filter, d.days_active
    FROM public.detachment_posts d, p WHERE d.detachment_id = p.detachment_id AND d.is_active
  ),
  items AS (SELECT * FROM public.detachment_post_proposal_items WHERE proposal_id = p_proposal_id)
  SELECT l.id,
         CASE WHEN i.op = 'deactivate' THEN false ELSE l.is_active END,
         COALESCE(i.post_type, l.post_type),
         COALESCE(i.shift_filter, l.shift_filter),
         COALESCE(i.days_active, l.days_active)
  FROM live l LEFT JOIN items i ON i.post_id = l.id
  UNION ALL
  SELECT i.id, true, i.post_type, i.shift_filter, i.days_active FROM items i WHERE i.op = 'create';
$$;

-- Next calendar date (PHT) that falls on the given weekday, today included.
CREATE OR REPLACE FUNCTION public.next_date_for_dow(p_dow text)
RETURNS date LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT ((now() AT TIME ZONE 'Asia/Manila')::date + g) FROM generate_series(0, 6) g
  WHERE lower(to_char((now() AT TIME ZONE 'Asia/Manila')::date + g, 'FMday')) = p_dow LIMIT 1;
$$;

-- SQL twin of authorizedGdsForDate(idofs, date, shift, 'permanent', false): signed sum of the
-- weekday column over rows whose [start_date, end_date] covers the date. Holiday overlay deliberately
-- ignored — the proposal gate reasons about the weekly pattern, not a specific holiday.
CREATE OR REPLACE FUNCTION public.idof_authorized_permanent(p_detachment_id uuid, p_date date, p_shift text)
RETURNS int LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE v_col text; v_sql text; v_n int;
BEGIN
  v_col := lower(to_char(p_date, 'Dy')) || CASE p_shift WHEN 'day' THEN '_ds_count' ELSE '_ns_count' END;
  v_sql := format(
    'SELECT GREATEST(0, COALESCE(SUM(CASE request_type WHEN ''increase'' THEN 1 ELSE -1 END * COALESCE(%I, 0)), 0))::int
       FROM public.idof_entries
      WHERE detachment_id = $1 AND post_type = ''permanent'' AND shift = $2
        AND start_date <= $3 AND (end_date IS NULL OR $3 <= end_date)', v_col);
  EXECUTE v_sql INTO v_n USING p_detachment_id, p_shift, p_date;
  RETURN COALESCE(v_n, 0);
END $$;

-- ---- grants: service_role only for the writers; the helpers follow ----
REVOKE EXECUTE ON FUNCTION public.apply_post_proposal(uuid, uuid, boolean)       FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.reject_post_proposal(uuid, uuid, text)         FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.post_proposal_after_table(uuid)                FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.next_date_for_dow(text)                        FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.idof_authorized_permanent(uuid, date, text)    FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.apply_post_proposal(uuid, uuid, boolean)       TO service_role;
GRANT  EXECUTE ON FUNCTION public.reject_post_proposal(uuid, uuid, text)         TO service_role;
GRANT  EXECUTE ON FUNCTION public.post_proposal_after_table(uuid)                TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.next_date_for_dow(text)                        TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.idof_authorized_permanent(uuid, date, text)    TO authenticated, service_role;

DO $$ BEGIN
  IF has_function_privilege('anon', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute')
     OR has_function_privilege('authenticated', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute')
     OR NOT has_function_privilege('service_role', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute') THEN
    RAISE EXCEPTION 'apply_post_proposal grants are wrong';
  END IF;
END $$;  -- replay-ok: pure privilege assertion, no prod rows involved
