-- 20270122100000_apply_post_proposal_site_lock_first.sql
-- #3037 + #3060: approving a post proposal and merging a site at the same moment could deadlock; Postgres then aborted one of the two with
-- "deadlock detected" and the admin saw "try again".
--
-- THE CYCLE. apply_post_proposal (live body = 20261020100100) locked the proposal row FOR UPDATE first and reached the site row (detachments) only LATER:
-- a `create` item's INSERT (its foreign key takes the site FOR KEY SHARE), a new area's INSERT (same), and the DAR switch-on UPDATE detachments (FOR NO KEY UPDATE).
-- merge_detachment (20270119100100) does it the other way round: step 9 locks the src and dst site rows FOR UPDATE, step 9e then locks the open proposals
-- (src: all of them; dst: every non-template one) FOR UPDATE. #3037 = the approval of the src's submitted proposal with the DAR switch-on (approval holds the proposal, wants the
-- site; merge holds the site, wants the proposal). #3060 = the same with the dst's proposal and one `create` item (the foreign key wants the dst site).
--
-- THE FIX (approval side only; merge_detachment is NOT touched). The approval now takes the site row BEFORE the proposal row, the order every other site-row locker uses
-- (the merge: site rows in step 9, then the proposals in 9e):
--     site row (FOR KEY SHARE) -> proposal row (FOR UPDATE) -> advisory post_proposal_apply:<site> -> the site's posts (FOR UPDATE) -> the writes
-- The site is not known before the proposal is read, so the proposal's detachment_id is read first WITHOUT a lock (v_site); after the proposal is locked the row is read again and,
-- when its site changed in between (an admin moved it), the approval stops with a plain message (P0001, shown as written by friendlyRpcError) instead of applying at a site
-- whose row it did not lock first. A proposal can only ever have been moved by a hand UPDATE; no screen does it.
-- Lock strength: FOR KEY SHARE conflicts only with FOR UPDATE / DELETE of the site row (the merge, a site delete), so it adds no wait against any other locker (it is
-- the same lock the later INSERTs' foreign keys take anyway). The DAR switch-on UPDATE (FOR NO KEY UPDATE) afterwards does not wait behind a merge that queued for the site
-- row: a queued FOR UPDATE does not block the holder's own later lock request, which is the case here (this transaction already holds a key-share on the row).
-- A site DELETE against an approval had the same inversion and is fixed by the same order.
-- RESIDUAL (unchanged, not fixed here): an admin's hand UPDATE moving an OPEN proposal to another site while a merge of that site runs (proposal row, then the new
-- site's key-share, against the merge's site, then proposal). No screen does that.
-- ROLLBACK: re-run section 1 of 20261020100100_dar_enabled_at_restamp_and_metrics.sql (CREATE OR REPLACE FUNCTION public.apply_post_proposal ...). Harmless on its own.
-- The body below is that 20261020100100 body verbatim (every comment kept) plus exactly two changes: the v_site pre-read and site lock before the proposal lock,
-- and the two refusals (moved site, site row not locked) after the existing not-found / template / status checks.
-- The site lock can match no row at READ COMMITTED when the site row is deleted while the approval waits for it; the approval then refuses (P0001) instead of running without the site lock.

-- Predecessor guard: the function restated below is the one 20261020100100 left (md5 of its source on the live catalog). A different body means another migration changed it first.
do $pre$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.apply_post_proposal(uuid,uuid,boolean)'::regprocedure) is distinct from '6ec20522edd447fd375f17311b9e799a' then
    raise exception 'apply_post_proposal(uuid,uuid,boolean) is not the body 20261020100100 left: restate from the current definition';
  end if;
end
$pre$;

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
  v_site     uuid;
  v_locked   boolean;
BEGIN
  -- Lock order (#3037, #3060): the SITE row first, then the proposal row, the same order merge_detachment uses (step 9 site rows, then 9e proposals). Taking the proposal first and
  -- reaching the site row later (a create item's foreign key, a new area, the DAR switch-on UPDATE) deadlocked with a merge of that site. FOR KEY SHARE conflicts only with
  -- FOR UPDATE / DELETE (the merge, a site delete), so it adds no wait against anyone else and the later UPDATE detachments (NO KEY UPDATE) is not queued behind a waiting merge.
  SELECT detachment_id INTO v_site FROM public.detachment_post_proposals WHERE id = p_proposal_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal % not found', p_proposal_id; END IF;
  PERFORM 1 FROM public.detachments WHERE id = v_site FOR KEY SHARE;
  v_locked := FOUND;

  SELECT * INTO p FROM public.detachment_post_proposals WHERE id = p_proposal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'proposal % not found', p_proposal_id; END IF;
  IF p.template_name IS NOT NULL THEN RAISE EXCEPTION 'proposal % is a template', p_proposal_id; END IF;
  IF p.status <> 'submitted' THEN RAISE EXCEPTION 'proposal % is % (expected submitted)', p_proposal_id, p.status; END IF;
  -- The site was read before the proposal was locked: if an admin moved the proposal meanwhile, the lock above is on the wrong site row. P0001 so the page shows the text as written.
  IF p.detachment_id IS DISTINCT FROM v_site THEN
    RAISE EXCEPTION 'This proposal was moved to another site while it was being approved. Reload the page and approve it again.' USING ERRCODE = 'P0001';
  END IF;
  -- The lock above matched no row: the site was deleted while this call waited for it (READ COMMITTED skips a deleted row), and the proposal read just now may belong to a site that was put back
  -- under the same id. Go on only with the site row held, as merge_detachment's own site lock does (20270119100100: PERFORM ... FOR KEY SHARE, IF NOT FOUND).
  IF NOT v_locked THEN
    RAISE EXCEPTION 'The site of this proposal changed while it was being approved. Reload the page and approve it again.' USING ERRCODE = 'P0001';
  END IF;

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

REVOKE EXECUTE ON FUNCTION public.apply_post_proposal(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.apply_post_proposal(uuid, uuid, boolean) TO service_role;

-- Postconditions: the catalog proves the ACL, the pins and the new lock order ------------------------------------------------------------------------------------
do $post$
declare
  v_problems text[] := '{}';
  v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.apply_post_proposal(uuid,uuid,boolean)'::regprocedure;
  if has_function_privilege('authenticated', 'public.apply_post_proposal(uuid,uuid,boolean)', 'EXECUTE') or has_function_privilege('anon', 'public.apply_post_proposal(uuid,uuid,boolean)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'apply_post_proposal is executable by a session role');
  end if;
  if not has_function_privilege('service_role', 'public.apply_post_proposal(uuid,uuid,boolean)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'apply_post_proposal lost its service_role grant');
  end if;
  if not (select p.prosecdef from pg_proc p where p.oid = 'public.apply_post_proposal(uuid,uuid,boolean)'::regprocedure) then
    v_problems := array_append(v_problems, 'apply_post_proposal is not SECURITY DEFINER');
  end if;
  if (select p.proconfig @> array['search_path=public, pg_temp'] from pg_proc p where p.oid = 'public.apply_post_proposal(uuid,uuid,boolean)'::regprocedure) is not true then
    v_problems := array_append(v_problems, 'apply_post_proposal lost its search_path');
  end if;
  if strpos(v_src, 'FROM public.detachments WHERE id = v_site FOR KEY SHARE') = 0
     or strpos(v_src, 'FROM public.detachments WHERE id = v_site FOR KEY SHARE') >= strpos(v_src, 'FROM public.detachment_post_proposals WHERE id = p_proposal_id FOR UPDATE') then
    v_problems := array_append(v_problems, 'apply_post_proposal does not lock the site row before the proposal row');
  end if;
  if strpos(v_src, 'was moved to another site while it was being approved') = 0 then
    v_problems := array_append(v_problems, 'apply_post_proposal lost the moved-site refusal');
  end if;
  if strpos(v_src, 'The site of this proposal changed while it was being approved') = 0 or strpos(v_src, 'v_locked := FOUND') = 0 then
    v_problems := array_append(v_problems, 'apply_post_proposal lost the refusal for a site lock that matched no row');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'apply_post_proposal_site_lock_first postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
