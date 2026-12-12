-- 20270101120000_master_sheet_multi_site_links.sql
-- Master sheet check, PR 2 (owner decision D1): ONE sheet row can cover SEVERAL app sites (a combined "A / B / C" row).
--
--   * master_sheet_links gets a surrogate `id` primary key; sheet_row_id is no longer unique. KEPT: detachment_id UNIQUE (a site belongs to at
--     most one sheet row). NEW: one skip per row (partial unique index) and an index on sheet_row_id. Existing rows carry over unchanged.
--   * master_sheet_set_link: one optional argument added (below); `pair` still means "this row has NO link yet" (so an old page or a lost bulk race can never add
--     a second site by accident), the new `add_site` adds a site to a row that already has one; `skip` is refused on a row with any site;
--     `unpair` deletes exactly the one link it names. master_sheet_pair_needs_main is gone (a slash row may pair to a sub). A 5th, optional argument
--     p_expected_run_id (the bulk confirm passes the read its exact matches came from) makes pair / add_site / skip raise master_sheet_run_stale when a
--     newer successful read exists; NULL (every other caller, an old page during the deploy window) changes nothing. The signature changes, so the
--     4-argument function is dropped first (no overload is left behind) and its comment and grants move to the new one.
--   * apply_master_sheet_import: same signature; picks name the site ({sheet_row_id, detachment_id, fields}); a pick without the
--     detachment_id key (a PR 1 page during the deploy window) is accepted only when the preview names exactly one site for that row.
--
-- Locking, one total order on link rows, used by both RPCs: set_link takes pg_advisory_xact_lock('master_sheet_link|<row>') (it serialises
-- every writer of ONE sheet row, which the old primary key did for the insert path), then the row's link rows ORDER BY (sheet_row_id, id)
-- FOR UPDATE. The import never takes the advisory lock: it locks the link rows of the chosen (row, site) pairs in the same (sheet_row_id, id)
-- order, THEN the detachments. Link rows in one order, detachments after them => no cycle between the two.
--
-- Recovery (PR 2 reverted while a row has >= 2 sites) is an owner-run script in the PR body, never part of this migration: it takes
-- LOCK TABLE ... IN EXCLUSIVE MODE, deletes the extra links and builds a unique index on sheet_row_id, so a late add_site fails 23505.
--
-- Prod: only on the owner's explicit go for this migration, BEFORE the code merges. Verify: link row count unchanged and one distinct,
-- non-null id per row.

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Links: many sites per sheet row
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.master_sheet_links ADD COLUMN IF NOT EXISTS id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE public.master_sheet_links DROP CONSTRAINT IF EXISTS master_sheet_links_pkey;
ALTER TABLE public.master_sheet_links ADD CONSTRAINT master_sheet_links_pkey PRIMARY KEY (id);
-- One skip per sheet row. A row with sites has no skip and a skipped row has no sites: master_sheet_set_link (the only write path) enforces it.
CREATE UNIQUE INDEX IF NOT EXISTS master_sheet_links_one_skip_per_row ON public.master_sheet_links (sheet_row_id) WHERE detachment_id IS NULL;
CREATE INDEX IF NOT EXISTS master_sheet_links_sheet_row_id_idx ON public.master_sheet_links (sheet_row_id);
-- Nothing but master_sheet_set_link writes links, and the primary key no longer stops a skip sitting beside a site: so the service role, which the
-- base migration left with direct writes, keeps SELECT only (the app only reads links with it).
REVOKE INSERT, UPDATE, DELETE ON public.master_sheet_links FROM service_role;
COMMENT ON TABLE public.master_sheet_links IS
  'Sheet Row ID <-> detachment. One sheet row can link several detachments (a combined row); a detachment links to at most one sheet row (UNIQUE detachment_id). A skip is detachment_id NULL + skip_reason, once per row, never next to a site. Written only by master_sheet_set_link.';

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. master_sheet_set_link: pair / add_site / skip / unpair
-- ---------------------------------------------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.master_sheet_set_link(text, text, uuid, text);
-- admin-tier-ok: master_sheet_set_link — the caller is gated by master_sheet_can_edit() (admin tier inside); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as lib/audit-log.ts: super_admin, department_manager, admin), not a role test.
CREATE FUNCTION public.master_sheet_set_link(
  p_action          text,
  p_sheet_row_id    text,
  p_detachment_id   uuid,
  p_skip_reason     text,
  p_expected_run_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_role   text;
  v_run    uuid;
  v_rows   integer;
  v_live   boolean;
  v_sites  integer;
  v_skips  integer;
  v_prev   uuid;
  v_op     text;
  v_target record;
BEGIN
  IF NOT (SELECT public.master_sheet_can_edit()) THEN
    RAISE EXCEPTION 'master_sheet: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('pair', 'add_site', 'skip', 'unpair') OR btrim(coalesce(p_sheet_row_id, '')) = '' THEN
    RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
  END IF;
  v_role := CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin'
                 WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'department_manager' = ANY (p.roles)) THEN 'department_manager'
                 ELSE 'admin' END;

  -- The checks below read after a lock wait and rely on a fresh snapshot per statement: under REPEATABLE READ a waiting writer would keep the snapshot
  -- from before the writer ahead of it committed and could add a skip next to that writer's site. Refused up front, as link_account_to_employee_atomic does.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'master_sheet_link_isolation' USING ERRCODE = 'P0001';
  END IF;
  -- Serialise every writer of this ONE sheet row (the primary key no longer does it for an insert). A statement of its own: the checks below must read
  -- AFTER the wait, so they see what the writer ahead of us committed (each statement takes a fresh snapshot).
  PERFORM pg_advisory_xact_lock(hashtextextended('master_sheet_link|' || p_sheet_row_id, 0));
  -- Then the row's link rows, in THE total order (sheet_row_id, id) the import uses too. An unpair that waits here finds the apply's result committed;
  -- an apply that waits on these locks finds its link gone and is stale.
  PERFORM 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = p_sheet_row_id ORDER BY l.sheet_row_id, l.id FOR UPDATE;
  SELECT count(*) FILTER (WHERE l.detachment_id IS NOT NULL), count(*) FILTER (WHERE l.detachment_id IS NULL)
    INTO v_sites, v_skips
    FROM public.master_sheet_links l WHERE l.sheet_row_id = p_sheet_row_id;

  IF p_action = 'unpair' THEN
    -- p_detachment_id and p_skip_reason are what the caller's page showed (NULL detachment = a skipped row; NULL reason = a paired one). Exactly that one
    -- link row goes; the row's other sites stay. A link another editor has since replaced, even by a skip with another reason, is not deleted.
    DELETE FROM public.master_sheet_links l WHERE l.sheet_row_id = p_sheet_row_id AND l.detachment_id IS NOT DISTINCT FROM p_detachment_id
                                              AND l.skip_reason IS NOT DISTINCT FROM p_skip_reason
    RETURNING l.detachment_id INTO v_prev;
    IF NOT FOUND THEN
      IF v_sites + v_skips > 0 THEN
        RAISE EXCEPTION 'master_sheet_link_changed' USING ERRCODE = 'P0001';
      END IF;
      RAISE EXCEPTION 'master_sheet_link_missing' USING ERRCODE = 'P0001';
    END IF;
    v_op := 'unpair';
    v_sites := v_sites - CASE WHEN v_prev IS NULL THEN 0 ELSE 1 END;
  ELSE
    -- pair / add_site / skip need the latest successful read to hold this Row ID exactly once, on a live row.
    SELECT r.id INTO v_run FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1;
    IF v_run IS NULL THEN
      RAISE EXCEPTION 'master_sheet_row_not_in_latest_read' USING ERRCODE = 'P0001';
    END IF;
    -- A caller that decided on an older read (the bulk confirm's exact match) is refused once a newer successful read exists, as the import refuses a superseded run.
    IF p_expected_run_id IS NOT NULL AND v_run IS DISTINCT FROM p_expected_run_id THEN
      RAISE EXCEPTION 'master_sheet_run_stale' USING ERRCODE = 'P0001';
    END IF;
    SELECT count(*), bool_and(s.is_live)
      INTO v_rows, v_live
      FROM public.master_sheet_rows s
     WHERE s.run_id = v_run AND s.sheet_row_id = p_sheet_row_id;
    IF v_rows <> 1 OR NOT coalesce(v_live, false) THEN
      RAISE EXCEPTION 'master_sheet_row_not_in_latest_read' USING ERRCODE = 'P0001';
    END IF;

    IF p_action = 'skip' THEN
      IF btrim(coalesce(p_skip_reason, '')) = '' THEN
        RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
      END IF;
      -- A row that already has a link (a site or a skip) is changed only by unpair first: a stale page must not overwrite it.
      IF v_sites + v_skips > 0 THEN
        RAISE EXCEPTION 'master_sheet_link_exists' USING ERRCODE = 'P0001';
      END IF;
      INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, paired_by)
      VALUES (p_sheet_row_id, NULL, btrim(p_skip_reason), v_uid);
      v_op := 'skip';
    ELSE
      IF p_detachment_id IS NULL THEN
        RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
      END IF;
      SELECT d.id, d.status INTO v_target FROM public.detachments d WHERE d.id = p_detachment_id;
      IF NOT FOUND OR v_target.status = 'terminated' THEN
        RAISE EXCEPTION 'master_sheet_pair_bad_target' USING ERRCODE = 'P0001';
      END IF;
      IF p_action = 'pair' THEN
        -- pair = the row has no link at all. A page that is out of date, or a bulk confirm that lost a race, never adds a second site.
        IF v_sites + v_skips > 0 THEN
          RAISE EXCEPTION 'master_sheet_link_exists' USING ERRCODE = 'P0001';
        END IF;
      ELSE
        -- add_site = one more site on a row that already has one (the explicit "Add another site" control only).
        IF v_skips > 0 THEN
          RAISE EXCEPTION 'master_sheet_link_exists' USING ERRCODE = 'P0001';
        END IF;
        IF v_sites = 0 THEN
          RAISE EXCEPTION 'master_sheet_link_missing' USING ERRCODE = 'P0001';
        END IF;
        IF EXISTS (SELECT 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = p_sheet_row_id AND l.detachment_id = p_detachment_id) THEN
          RAISE EXCEPTION 'master_sheet_link_exists' USING ERRCODE = 'P0001';
        END IF;
      END IF;
      -- A detachment already linked to ANOTHER sheet row raises 23505 on master_sheet_links_detachment_id_key (the action maps it).
      INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, paired_by)
      VALUES (p_sheet_row_id, p_detachment_id, NULL, v_uid);
      v_op := p_action;
      v_sites := v_sites + 1;
    END IF;
  END IF;

  -- The trail lives in the transaction, so a direct RPC call leaves it too: who, when (created_at), which row, the target it had / has, how many sites remain.
  INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  VALUES (v_uid, (SELECT lower(u.email) FROM auth.users u WHERE u.id = v_uid), v_role,
          'detachment.master_sheet.pair', 'master_sheet', p_sheet_row_id,
          jsonb_build_object('op', v_op, 'sheetRowId', p_sheet_row_id,
                             'detachmentId', CASE WHEN v_op IN ('pair', 'add_site') THEN p_detachment_id END,
                             'previousDetachmentId', CASE WHEN v_op = 'unpair' THEN v_prev END,
                             'siteCount', v_sites, 'source', 'rpc'));

  -- Last, after every write and so after every lock wait above (the link insert's FK takes FOR KEY SHARE on the detachment, which a FOR UPDATE holder blocks): a
  -- read published meanwhile supersedes the one the caller decided on, and raising rolls the link back. Same as the last check of apply_master_sheet_import.
  IF p_expected_run_id IS NOT NULL AND p_action <> 'unpair'
     AND (SELECT r.id FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1) IS DISTINCT FROM p_expected_run_id THEN
    RAISE EXCEPTION 'master_sheet_run_stale' USING ERRCODE = 'P0001';
  END IF;
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_set_link(text, text, uuid, text, uuid) IS
  'SECURITY DEFINER on purpose: the session has no write grant on master_sheet_links. First statement is master_sheet_can_edit() (42501), which is the whole authorization; it writes master_sheet_links and appends one audit_log row per pair / add_site / skip / unpair.';
REVOKE ALL ON FUNCTION public.master_sheet_set_link(text, text, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_set_link(text, text, uuid, text, uuid) TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. apply_master_sheet_import: picks are per (sheet row, site)
-- ---------------------------------------------------------------------------------------------------------------------
-- apply_master_sheet_import: one transaction. Order: edit gate; claim the preview (a second concurrent call blocks here and then
-- finds it used); fresh read evidence; picks resolved to (sheet row, site); per picked row "same sheet row" by projection; lock the link rows
-- of the chosen pairs in (sheet_row_id, id) order (then each pair must still be a link); lock the detachments FOR NO KEY UPDATE (not FOR UPDATE:
-- it would conflict with the FOR KEY SHARE every FK insert takes); typed validation; ONE update per detachment guarded by every field's
-- IS NOT DISTINCT FROM old; log. Any raise rolls back all of it, the claim included.
CREATE OR REPLACE FUNCTION public.apply_master_sheet_import(
  p_preview_id   uuid,
  p_fresh_run_id uuid,
  p_picks        jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET statement_timeout = '120s'
SET lock_timeout = '10s'
AS $fn$
DECLARE
  -- The only columns this function can ever write. Dynamic SQL below takes column names from here via format('%I'), never from the caller.
  c_fields constant text[] := ARRAY['batch_id', 'reliever_ratio', 'min_years_experience', 'height_req', 'lady_guard_required',
                                    'lg_height_req', 'education_req', 'uniform_type', 'ppe_exposed', 'ojt_allowance',
                                    'additional_req', 'final_interview_by', 'ojt_days'];
  v_uid     uuid := (SELECT auth.uid());
  v_prev    record;
  v_pick    jsonb;
  v_sid     text;
  v_field   text;
  v_count   integer;
  v_item    jsonb;
  v_chosen  jsonb := '[]'::jsonb;
  v_sids    text[] := ARRAY[]::text[];   -- distinct sheet rows picked
  v_pairs   text[] := ARRAY[]::text[];   -- distinct '<row>|<site>' pairs picked
  v_keys    text[] := ARRAY[]::text[];   -- '<row>|<site>|<field>' items picked
  v_site    text;
  v_pairkey text;
  v_fresh   record;
  v_old_row record;
  v_link    record;
  v_nlinks  integer := 0;
  v_ndets   integer := 0;
  v_dets    uuid[];
  v_det     uuid;
  v_new     jsonb;
  v_old     jsonb;
  v_val     text;
  v_raw     text;
  v_sql     text;
  v_rows    integer;
BEGIN
  IF NOT (SELECT public.master_sheet_can_edit()) THEN
    RAISE EXCEPTION 'master_sheet: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_picks IS NULL OR jsonb_typeof(p_picks) <> 'array' OR jsonb_array_length(p_picks) = 0 THEN
    RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
  END IF;

  -- 1. Claim the preview first: one use, by its creator, before it expires.
  UPDATE public.master_sheet_import_previews pv
     SET consumed_at = now(), consumed_run_id = p_fresh_run_id
   WHERE pv.id = p_preview_id AND pv.consumed_at IS NULL AND pv.created_by = v_uid AND pv.expires_at > now()
  RETURNING pv.run_id, pv.items, pv.created_at INTO v_prev;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'master_sheet_import_used' USING ERRCODE = 'P0001';
  END IF;

  -- 2. Fresh read evidence: a read of this user, for an import, that started after the preview, finished within 5 minutes and is the newest ok read.
  --    The session cannot write runs, so it cannot forge one.
  IF p_fresh_run_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.master_sheet_runs r
        WHERE r.id = p_fresh_run_id AND r.kind = 'read' AND r.trigger = 'import' AND r.triggered_by = v_uid
          AND r.outcome = 'ok' AND r.started_at >= v_prev.created_at AND r.finished_at > now() - interval '5 minutes'
          -- and it is still the newest successful read: a later ok read (anyone's) supersedes it
          AND NOT EXISTS (SELECT 1 FROM public.master_sheet_runs n WHERE n.outcome = 'ok' AND n.run_seq > r.run_seq)) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- 3. Resolve every pick to a (sheet row, site) FIRST, then parse its fields into the chosen preview items (each must exist exactly once in the
  --    preview for that row AND site, on an allowlisted field). A pick names its site (detachment_id). A pick WITHOUT the key (a PR 1 page during the
  --    deploy window) is the legacy form: it resolves only when every preview item of that row names ONE and the same site (the preview is immutable,
  --    so a site linked later cannot change the answer); otherwise it is refused. An explicit null or non-uuid detachment_id is refused too.
  --    The duplicate key is row|site|field AFTER resolution, so a legacy and an explicit pick cannot select one item twice.
  FOR v_pick IN SELECT e.value FROM jsonb_array_elements(p_picks) AS e(value) LOOP
    -- NULL-safe: a pick without 'sheet_row_id' or 'fields' makes jsonb_typeof() NULL, which a plain <> would let through.
    IF jsonb_typeof(v_pick) IS DISTINCT FROM 'object' OR jsonb_typeof(v_pick -> 'sheet_row_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_pick -> 'fields') IS DISTINCT FROM 'array'
       OR coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(v_pick -> 'fields') = 'array' THEN v_pick -> 'fields' END), 0) = 0 THEN
      RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
    END IF;
    v_sid := v_pick ->> 'sheet_row_id';
    IF v_pick ? 'detachment_id' THEN
      IF jsonb_typeof(v_pick -> 'detachment_id') IS DISTINCT FROM 'string'
         OR (v_pick ->> 'detachment_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
      END IF;
      v_site := lower(v_pick ->> 'detachment_id');
    ELSE
      SELECT count(DISTINCT coalesce(lower(it.value ->> 'detachment_id'), '')), min(coalesce(lower(it.value ->> 'detachment_id'), ''))
        INTO v_count, v_site
        FROM jsonb_array_elements(v_prev.items) AS it(value)
       WHERE it.value ->> 'sheet_row_id' = v_sid;
      IF v_count <> 1 OR v_site = '' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
      END IF;
    END IF;
    v_pairkey := format('%s|%s', v_sid, v_site);
    IF NOT (v_pairkey = ANY (v_pairs)) THEN
      v_pairs := v_pairs || v_pairkey;
    END IF;
    IF NOT (v_sid = ANY (v_sids)) THEN
      v_sids := v_sids || v_sid;
    END IF;
    FOR v_field IN SELECT e.value FROM jsonb_array_elements_text(v_pick -> 'fields') AS e(value) LOOP
      IF NOT (v_field = ANY (c_fields)) THEN
        RAISE EXCEPTION 'master_sheet_import_bad_field' USING ERRCODE = 'P0001';
      END IF;
      IF (v_pairkey || '|' || v_field) = ANY (v_keys) THEN
        RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
      END IF;
      v_keys := v_keys || (v_pairkey || '|' || v_field);
      SELECT count(*) INTO v_count FROM jsonb_array_elements(v_prev.items) AS it(value)
       WHERE it.value ->> 'sheet_row_id' = v_sid AND lower(it.value ->> 'detachment_id') = v_site AND it.value ->> 'field' = v_field;
      IF v_count <> 1 THEN
        RAISE EXCEPTION 'master_sheet_import_bad_picks' USING ERRCODE = 'P0001';
      END IF;
      SELECT it.value INTO v_item FROM jsonb_array_elements(v_prev.items) AS it(value)
       WHERE it.value ->> 'sheet_row_id' = v_sid AND lower(it.value ->> 'detachment_id') = v_site AND it.value ->> 'field' = v_field;
      v_chosen := v_chosen || jsonb_build_array(v_item);
    END LOOP;
  END LOOP;

  -- 4. The same sheet row: held exactly once, live, with the same import projection in the fresh read and the preview's read (per sheet row, not per site).
  FOREACH v_sid IN ARRAY v_sids LOOP
    SELECT count(*) INTO v_count FROM public.master_sheet_rows s WHERE s.run_id = p_fresh_run_id AND s.sheet_row_id = v_sid;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
    SELECT count(*) INTO v_count FROM public.master_sheet_rows s WHERE s.run_id = v_prev.run_id AND s.sheet_row_id = v_sid;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
    SELECT s.is_live, s.data INTO v_fresh FROM public.master_sheet_rows s WHERE s.run_id = p_fresh_run_id AND s.sheet_row_id = v_sid;
    SELECT s.data INTO v_old_row FROM public.master_sheet_rows s WHERE s.run_id = v_prev.run_id AND s.sheet_row_id = v_sid;
    IF NOT v_fresh.is_live
       OR public.master_sheet_import_projection(v_fresh.data) IS DISTINCT FROM public.master_sheet_import_projection(v_old_row.data) THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  -- 5. Lock the link rows of the chosen (row, site) pairs in THE total order (sheet_row_id, id) that master_sheet_set_link uses, then every chosen pair
  --    must still be a link: the number of DISTINCT chosen pairs must equal the rows locked (a site unpaired or re-pointed since the preview is stale).
  FOR v_link IN
    SELECT l.id FROM public.master_sheet_links l
     WHERE l.sheet_row_id = ANY (v_sids) AND (l.sheet_row_id || '|' || l.detachment_id::text) = ANY (v_pairs)
     ORDER BY l.sheet_row_id, l.id FOR UPDATE
  LOOP
    v_nlinks := v_nlinks + 1;
  END LOOP;
  IF v_nlinks <> cardinality(v_pairs) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- 6. The lady-guard group is one unit PER (row, site): if any member of a site was picked, every member the preview offered for that site must be.
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_prev.items) AS it(value)
        WHERE it.value ->> 'group' = 'lg'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_chosen) AS c(value)
                       WHERE c.value ->> 'sheet_row_id' = it.value ->> 'sheet_row_id'
                         AND lower(c.value ->> 'detachment_id') = lower(it.value ->> 'detachment_id') AND c.value ->> 'group' = 'lg')
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_chosen) AS c(value)
                           WHERE c.value ->> 'sheet_row_id' = it.value ->> 'sheet_row_id'
                             AND lower(c.value ->> 'detachment_id') = lower(it.value ->> 'detachment_id') AND c.value ->> 'field' = it.value ->> 'field')) THEN
    RAISE EXCEPTION 'master_sheet_import_partial_group' USING ERRCODE = 'P0001';
  END IF;

  -- 7. Typed validation of every new value. A missing or JSON-null new is refused; false and 0 are real values.
  FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_chosen) AS e(value) LOOP
    v_field := v_item ->> 'field';
    v_val := v_item #>> '{new}';
    IF v_item -> 'new' IS NULL OR jsonb_typeof(v_item -> 'new') = 'null' THEN
      RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
    END IF;
    IF v_field IN ('lady_guard_required', 'ppe_exposed', 'ojt_allowance') THEN
      IF jsonb_typeof(v_item -> 'new') <> 'boolean' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'min_years_experience' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'number' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
      IF v_val::numeric < 0 THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'ojt_days' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'number' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
      IF v_val::numeric <> trunc(v_val::numeric) OR v_val::numeric NOT BETWEEN 0 AND 60 THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'reliever_ratio' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'string' OR v_val NOT IN ('4:1', '5:1', '6:1') THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_field = 'batch_id' THEN
      IF jsonb_typeof(v_item -> 'new') <> 'string' OR v_val !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
      -- The batch must still be active AND still carry the number the fresh sheet row names (a renumber since the preview is stale).
      IF NOT EXISTS (SELECT 1 FROM public.payroll_batches b
                       JOIN public.master_sheet_rows s ON s.run_id = p_fresh_run_id AND s.sheet_row_id = v_item ->> 'sheet_row_id'
                      WHERE b.id = v_val::uuid AND b.active AND b.batch_number::text = s.data ->> 'batch') THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      IF jsonb_typeof(v_item -> 'new') <> 'string' OR btrim(v_val) = '' THEN
        RAISE EXCEPTION 'master_sheet_import_bad_value' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END LOOP;

  -- 8. Lock the detachments (sorted, FOR NO KEY UPDATE), then ONE guarded update per detachment.
  SELECT array_agg(DISTINCT (c.value ->> 'detachment_id')::uuid ORDER BY (c.value ->> 'detachment_id')::uuid)
    INTO v_dets FROM jsonb_array_elements(v_chosen) AS c(value);
  -- A uniform change fires the option-list statement trigger (shared advisory lock); option_list_rename takes that lock first and
  -- then updates detachments, so take it BEFORE the detachment row locks to keep one lock order.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_chosen) AS c(value) WHERE c.value ->> 'field' = 'uniform_type') THEN
    PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));
  END IF;
  -- A detachment terminated since it was paired is no longer a target (the count check below then raises stale).
  FOR v_det IN SELECT d.id FROM public.detachments d WHERE d.id = ANY (v_dets) AND d.status <> 'terminated' ORDER BY d.id FOR NO KEY UPDATE LOOP
    v_ndets := v_ndets + 1;
  END LOOP;
  IF v_ndets <> cardinality(v_dets) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  -- 8b. Re-check, now that the locks are held, what the checks above could only read before a lock wait.
  FOR v_item IN SELECT e.value FROM jsonb_array_elements(v_chosen) AS e(value) WHERE e.value ->> 'field' IN ('batch_id', 'uniform_type')
                 ORDER BY e.value ->> 'field', e.value ->> 'new' LOOP
    IF v_item ->> 'field' = 'batch_id' THEN
      -- Lock the batch (FOR SHARE, in a fixed order) so the batch editor cannot renumber or deactivate it before the write.
      PERFORM 1 FROM public.payroll_batches b
        JOIN public.master_sheet_rows s ON s.run_id = p_fresh_run_id AND s.sheet_row_id = v_item ->> 'sheet_row_id'
       WHERE b.id = (v_item ->> 'new')::uuid AND b.active AND b.batch_number::text = s.data ->> 'batch'
         FOR SHARE OF b;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      -- The preview stored the alias-resolved label; an option-list merge undone since means the sheet's own label now resolves elsewhere.
      SELECT s.data #>> '{specs,uniform}' INTO v_raw FROM public.master_sheet_rows s
       WHERE s.run_id = p_fresh_run_id AND s.sheet_row_id = v_item ->> 'sheet_row_id';
      IF v_raw IS NULL OR public._option_list_resolve('uniform_type', v_raw, v_uid) IS DISTINCT FROM (v_item ->> 'new') THEN
        RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END LOOP;
  FOREACH v_det IN ARRAY v_dets LOOP
    SELECT jsonb_object_agg(c.value ->> 'field', c.value -> 'new'), jsonb_object_agg(c.value ->> 'field', c.value -> 'old')
      INTO v_new, v_old
      FROM jsonb_array_elements(v_chosen) AS c(value) WHERE (c.value ->> 'detachment_id')::uuid = v_det;
    -- SET only the picked columns (so UPDATE OF triggers on other columns do not fire); WHERE carries every picked field's old value.
    SELECT 'UPDATE public.detachments d SET ' ||
             string_agg(format('%I = %s', f.col, f.set_expr), ', ') ||
           ' WHERE d.id = $3 AND ' ||
             string_agg(format('d.%I IS NOT DISTINCT FROM %s', f.col, f.old_expr), ' AND ')
      INTO v_sql
      FROM (
        SELECT k.col,
               CASE k.col
                 WHEN 'batch_id'              THEN format('($1 ->> %L)::uuid', k.col)
                 WHEN 'min_years_experience'  THEN format('($1 ->> %L)::numeric', k.col)
                 WHEN 'ojt_days'              THEN format('($1 ->> %L)::integer', k.col)
                 WHEN 'lady_guard_required'   THEN format('($1 ->> %L)::boolean', k.col)
                 WHEN 'ppe_exposed'           THEN format('($1 ->> %L)::boolean', k.col)
                 WHEN 'ojt_allowance'         THEN format('($1 ->> %L)::boolean', k.col)
                 ELSE format('btrim($1 ->> %L)', k.col)
               END AS set_expr,
               CASE k.col
                 WHEN 'batch_id'              THEN format('($2 ->> %L)::uuid', k.col)
                 WHEN 'min_years_experience'  THEN format('($2 ->> %L)::numeric', k.col)
                 WHEN 'ojt_days'              THEN format('($2 ->> %L)::integer', k.col)
                 WHEN 'lady_guard_required'   THEN format('($2 ->> %L)::boolean', k.col)
                 WHEN 'ppe_exposed'           THEN format('($2 ->> %L)::boolean', k.col)
                 WHEN 'ojt_allowance'         THEN format('($2 ->> %L)::boolean', k.col)
                 ELSE format('($2 ->> %L)', k.col)
               END AS old_expr
          FROM (SELECT unnest(c_fields) AS col) k
         WHERE v_new ? k.col
      ) f;
    -- A lone lg_height_req (the flag was already true at preview, so the planner did not offer it; step 6 forces the flag in whenever it
    -- was offered) is only valid while the flag is still true: another editor switching it off since makes the height orphaned.
    IF v_new ? 'lg_height_req' AND NOT v_new ? 'lady_guard_required' THEN
      v_sql := v_sql || ' AND d.lady_guard_required IS TRUE';
    END IF;
    -- The reverse: a lone flag is only valid while the height the preview left out (it equalled the sheet's) is still the saved one.
    IF v_new ? 'lady_guard_required' AND NOT v_new ? 'lg_height_req' THEN
      SELECT c.value INTO v_item FROM jsonb_array_elements(v_chosen) AS c(value)
       WHERE (c.value ->> 'detachment_id')::uuid = v_det AND c.value ->> 'field' = 'lady_guard_required';
      IF v_item ? 'lg_height_app' THEN
        v_sql := v_sql || ' AND d.lg_height_req IS NOT DISTINCT FROM ($2 ->> ''lg_height_req'')';
        v_old := v_old || jsonb_build_object('lg_height_req', v_item -> 'lg_height_app');
      END IF;
    END IF;
    EXECUTE v_sql USING v_new, v_old, v_det;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.master_sheet_import_log (preview_id, detachment_id, field, old_value, new_value, applied_by)
    -- new_value is what the row now HOLDS (a uniform alias is stored as its canonical label by the option-list trigger), not what the preview offered.
    SELECT p_preview_id, v_det, c.value ->> 'field', c.value -> 'old',
           (SELECT to_jsonb(d) -> (c.value ->> 'field') FROM public.detachments d WHERE d.id = v_det), v_uid
      FROM jsonb_array_elements(v_chosen) AS c(value) WHERE (c.value ->> 'detachment_id')::uuid = v_det;
  END LOOP;

  -- Last, after every write and so after every lock wait in this function (the batch FOR SHARE, the detachment updates and their triggers, the
  -- log insert's FOR KEY SHARE on the applier's profile row): a read that finished during any of them supersedes the supplied one, and raising
  -- here rolls every write back. Best effort: a read published between this check and COMMIT is equivalent to one published right after the
  -- commit. The written values stay guarded by the row locks and the per-field old-value WHERE above.
  IF EXISTS (SELECT 1 FROM public.master_sheet_runs r JOIN public.master_sheet_runs n ON n.outcome = 'ok' AND n.run_seq > r.run_seq
              WHERE r.id = p_fresh_run_id) THEN
    RAISE EXCEPTION 'master_sheet_import_stale' USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object('detachments', cardinality(v_dets), 'fields', jsonb_array_length(v_chosen));
END
$fn$;
COMMENT ON FUNCTION public.apply_master_sheet_import(uuid, uuid, jsonb) IS
  'SECURITY DEFINER on purpose: it must write master_sheet_import_log and mark the preview used, for which the session holds no grant. First statement is master_sheet_can_edit() (42501), the only gate; writes only the allowlisted detachments columns, the log and the preview claim.';
REVOKE ALL ON FUNCTION public.apply_master_sheet_import(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_master_sheet_import(uuid, uuid, jsonb) TO authenticated;
