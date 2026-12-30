-- 20270325100000_reactivate_detachment_post.sql
-- #495: a deactivated DAR post can be brought back. A post proposal item gets a fourth op, 'reactivate': the same detachment_posts row (same id, post_code,
-- display_order, history) becomes active again with the item's name, shift, days, type, area and hours.
--   * No command role on a reactivate (CHECK below): the role may have gone to another post since, and merge_detachment reserves roles from create / update
--     items only. merge_detachment is NOT touched: its post_code clash check already sees the post's own row.
--   * Hours follow the update rule: a window different from the stored one (clearing included) needs a linked IDOF. Twin of lib/post-proposals/gate.ts.
--   * Headcount: post_proposal_after_table counts the post with the item's fields, so the IDOF gate treats it like a create.
--   * A post already active is refused (P0001), after the optimistic lock.
--   * An update of a deactivated post is refused too (P0001), after the lock: it would give a post nobody works a command role.
--   * An item naming an area of another site is refused (P0001), for create, update and reactivate alike.
-- #635: a deactivated post kept its DC / ADC role, and detachment_posts_one_dc_per_det / _one_adc_per_det count inactive rows, so the role could not go to another post.
--   * apply_post_proposal frees every role the request gives up (a deactivated post, an update that clears or changes it) BEFORE it writes any item, so one request
--     can hand the role over whatever the order of its rows.
--   * Posts already inactive lose their role once, at the end of this file.
-- apply_post_proposal_checked and save_post_proposal_draft are unchanged (the first calls the function below, the second passes op through).
-- ROLLBACK: delete or reject any request holding a reactivate item, re-run the two function definitions of 20270122100000 (apply_post_proposal) and
-- 20260915100100 (post_proposal_after_table), then restore the two CHECKs and drop the command-role one.

-- Predecessor guard: the two functions restated below are the live ones (md5 of prosrc on the live catalog). A different body means another migration changed one first.
do $pre$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.apply_post_proposal(uuid,uuid,boolean)'::regprocedure) is distinct from '723363eb32c8c9c3399ffeb8c61eefa9' then
    raise exception 'apply_post_proposal(uuid,uuid,boolean) is not the body 20270122100000 left: restate from the current definition';
  end if;
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.post_proposal_after_table(uuid)'::regprocedure) is distinct from '32293b0315aef387afa59d804ca5748f' then
    raise exception 'post_proposal_after_table(uuid) is not the body 20260915100100 left: restate from the current definition';
  end if;
end
$pre$;

-- Wrapped in DO: a top-level DROP CONSTRAINT cannot be auto-applied. The "what a new post must carry" CHECK was created unnamed, so it is found by definition.
do $checks$
declare
  v_required text[];
begin
  select array_agg(c.conname::text) into v_required
    from pg_constraint c
   where c.conrelid = 'public.detachment_post_proposal_items'::regclass and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%post_name IS NOT NULL%';
  if cardinality(v_required) is distinct from 1 then
    raise exception 'expected one CHECK on detachment_post_proposal_items requiring post_name, found %', coalesce(cardinality(v_required), 0);
  end if;
  execute format('alter table public.detachment_post_proposal_items drop constraint %I', v_required[1]);
  execute format($ddl$alter table public.detachment_post_proposal_items add constraint %I
    check (op not in ('create', 'reactivate') or (post_code is not null and post_name is not null and shift_filter is not null
                                                  and days_active is not null and post_type is not null))$ddl$, v_required[1]);

  alter table public.detachment_post_proposal_items drop constraint detachment_post_proposal_items_op_check;
  alter table public.detachment_post_proposal_items add constraint detachment_post_proposal_items_op_check
    check (op in ('create', 'update', 'deactivate', 'reactivate'));

  alter table public.detachment_post_proposal_items add constraint detachment_post_proposal_items_reactivate_no_role_check
    check (op <> 'reactivate' or command_role is null);
end
$checks$;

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
  SELECT i.id, true, i.post_type, i.shift_filter, i.days_active FROM items i WHERE i.op = 'create'
  UNION ALL
  -- A post coming back counts with the item's fields, under its own id. Only a post that is inactive now: an active one is in `live` already.
  SELECT d.id, true, i.post_type, i.shift_filter, i.days_active
  FROM items i JOIN public.detachment_posts d ON d.id = i.post_id, p
  WHERE i.op = 'reactivate' AND d.detachment_id = p.detachment_id AND NOT d.is_active;
$$;

REVOKE EXECUTE ON FUNCTION public.post_proposal_after_table(uuid) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.post_proposal_after_table(uuid) TO authenticated, service_role;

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
    -- Checked after the optimistic lock: here the post is as the request captured it (or no stamp was sent) and there is nothing to bring back.
    IF it.op = 'reactivate' AND v_live.is_active THEN
      RAISE EXCEPTION 'Post % is already active. Remove it from this request and send it again.', v_live.post_code
        USING ERRCODE = 'P0001';
    END IF;
    IF it.op = 'deactivate' AND COALESCE(btrim(it.note), '') = '' THEN
      -- v_live is populated above for every non-create op, so name the post the way the next
      -- line does rather than showing an admin a raw uuid they cannot act on.
      RAISE EXCEPTION 'deactivating % needs a reason', v_live.post_code;
    END IF;
    IF it.op IN ('create', 'reactivate') AND COALESCE(array_length(it.days_active, 1), 0) = 0 THEN
      RAISE EXCEPTION 'post % has no active days', it.post_code;
    END IF;
    -- The item's area is written as sent, and the area sync trigger then lists the post under it: only an area of this site may be named.
    IF it.op <> 'deactivate' AND it.area_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.inspection_quadrants q WHERE q.id = it.area_id AND q.detachment_id = p.detachment_id) THEN
      RAISE EXCEPTION 'The area chosen for post % is not at this site. Choose another area and send the request again.',
        CASE WHEN it.op = 'create' THEN it.post_code ELSE v_live.post_code END
        USING ERRCODE = 'P0001';
    END IF;
    IF it.op = 'update' AND NOT v_live.is_active THEN
      RAISE EXCEPTION 'Post % is deactivated. Use Reactivate to bring it back, then send the request again.', v_live.post_code
        USING ERRCODE = 'P0001';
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
  -- A reactivate follows the update rule: compared with the window the deactivated post still stores.
  IF p.idof_entry_id IS NULL AND EXISTS (
       SELECT 1 FROM public.detachment_post_proposal_items i
       LEFT JOIN public.detachment_posts d ON d.id = i.post_id
       WHERE i.proposal_id = p.id
         AND ( (i.op = 'create'
                AND (i.ds_start IS NOT NULL OR i.ds_end IS NOT NULL
                     OR i.ns_start IS NOT NULL OR i.ns_end IS NOT NULL))
            OR (i.op IN ('update', 'reactivate')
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
  -- Roles this request gives up are freed first (#635): the one-DC / one-ADC unique indexes are checked row by row and count inactive posts, so a role still held by a post
  -- written later in this loop, or by one being deactivated, would refuse the post that takes it over.
  UPDATE public.detachment_posts d SET command_role = NULL
    FROM public.detachment_post_proposal_items i
   WHERE i.proposal_id = p.id AND i.post_id = d.id AND d.command_role IS NOT NULL
     AND (i.op = 'deactivate' OR (i.op = 'update' AND i.command_role IS DISTINCT FROM d.command_role));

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
    ELSIF it.op = 'reactivate' THEN
      -- The post's own row comes back: post_code and display_order are never assigned, and it returns without a command role
      -- (another post may hold it now).
      UPDATE public.detachment_posts SET
        is_active    = true,
        post_name    = btrim(it.post_name),
        shift_filter = it.shift_filter,
        command_role = NULL,
        days_active  = it.days_active,
        post_type    = it.post_type,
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

-- Posts deactivated before this file still hold their role (#635). A site without one is untouched; from zero there is no such post.
UPDATE public.detachment_posts SET command_role = NULL WHERE NOT is_active AND command_role IS NOT NULL;

-- Postconditions: the catalog proves the grants, the security context, the search_path pins and the CHECKs ----------------------------------------------------------
do $post$
declare
  v_problems text[] := '{}';
  v_apply constant regprocedure := 'public.apply_post_proposal(uuid,uuid,boolean)'::regprocedure;
  v_after constant regprocedure := 'public.post_proposal_after_table(uuid)'::regprocedure;
begin
  if has_function_privilege('authenticated', v_apply, 'EXECUTE') or has_function_privilege('anon', v_apply, 'EXECUTE') then
    v_problems := array_append(v_problems, 'apply_post_proposal is executable by a session role'::text);
  end if;
  if not has_function_privilege('service_role', v_apply, 'EXECUTE') then
    v_problems := array_append(v_problems, 'apply_post_proposal lost its service_role grant'::text);
  end if;
  if not (select p.prosecdef from pg_proc p where p.oid = v_apply) then
    v_problems := array_append(v_problems, 'apply_post_proposal is not SECURITY DEFINER'::text);
  end if;
  if (select p.proconfig @> array['search_path=public, pg_temp'] from pg_proc p where p.oid = v_apply) is not true then
    v_problems := array_append(v_problems, 'apply_post_proposal lost its search_path'::text);
  end if;
  if has_function_privilege('anon', v_after, 'EXECUTE') then
    v_problems := array_append(v_problems, 'post_proposal_after_table is executable by anon'::text);
  end if;
  if not has_function_privilege('authenticated', v_after, 'EXECUTE') or not has_function_privilege('service_role', v_after, 'EXECUTE') then
    v_problems := array_append(v_problems, 'post_proposal_after_table lost a grant'::text);
  end if;
  if (select p.prosecdef from pg_proc p where p.oid = v_after) then
    v_problems := array_append(v_problems, 'post_proposal_after_table became SECURITY DEFINER'::text);
  end if;
  if (select p.proconfig @> array['search_path=public, pg_temp'] from pg_proc p where p.oid = v_after) is not true then
    v_problems := array_append(v_problems, 'post_proposal_after_table lost its search_path'::text);
  end if;
  if not exists (select 1 from pg_constraint c where c.conrelid = 'public.detachment_post_proposal_items'::regclass
                    and c.conname = 'detachment_post_proposal_items_op_check' and c.convalidated and pg_get_constraintdef(c.oid) like '%''reactivate''%') then
    v_problems := array_append(v_problems, 'the op CHECK does not allow reactivate'::text);
  end if;
  if not exists (select 1 from pg_constraint c where c.conrelid = 'public.detachment_post_proposal_items'::regclass
                    and c.contype = 'c' and c.convalidated and pg_get_constraintdef(c.oid) like '%''reactivate''%' and pg_get_constraintdef(c.oid) like '%post_name IS NOT NULL%') then
    v_problems := array_append(v_problems, 'a reactivate item is not held to the required post fields'::text);
  end if;
  if not exists (select 1 from pg_constraint c where c.conrelid = 'public.detachment_post_proposal_items'::regclass
                    and c.conname = 'detachment_post_proposal_items_reactivate_no_role_check' and c.convalidated) then
    v_problems := array_append(v_problems, 'the no-command-role CHECK on reactivate is missing'::text);
  end if;
  if exists (select 1 from public.detachment_posts d where not d.is_active and d.command_role is not null) then
    v_problems := array_append(v_problems, 'a deactivated post still holds a command role'::text);
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'reactivate_detachment_post postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
