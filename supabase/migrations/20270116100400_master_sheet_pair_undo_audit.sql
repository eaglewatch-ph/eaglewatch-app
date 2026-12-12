-- 20270116100400_master_sheet_pair_undo_audit.sql
-- Three follow-ups of PR #2794 (the "Looks right" check of automatic master sheet pairs, 20270113110000, already merged; that file is not edited, its
-- functions are redefined here, SECURITY DEFINER / search_path = '' and the same EXECUTE grants; mark_checked changes its return type, so it is dropped
-- (DO-wrapped) and re-created, apply_master_sheet_import keeps its signature and is replaced with CREATE OR REPLACE):
--
--   1. #2803 master_sheet_mark_auto_pairs_checked: now appends ONE audit_log row, in the same transaction as the stamp, when it marked more than zero links
--      (action 'detachment.master_sheet.pair', metadata op 'mark_checked', count, and the marked pairs as {linkId, sheetRowId, detachmentId}). Before, the only
--      record was the by / at columns on the link, which an unpair deletes with the row. The actor fields are filled exactly as master_sheet_set_link fills
--      them (actor_id = the caller, actor_email = lower(auth.users.email), actor_role = super_admin / department_manager / admin). It now RETURNS jsonb
--      {count, checkedAt, links}: what THIS call changed (count, the one check timestamp it stamped (clock_timestamp(), taken once per call, so two marks in one transaction never share an instant) as text, passed through unchanged because a JS Date
--      round-trip drops Postgres microseconds, and the changed links as {linkId, sheetRowId, detachmentId}), so an Undo can name exactly those checks.
--   2. #2804 master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean) -> integer: the undo of 1 and "Send back to review". Same pair shape ({id, sheet_row_id,
--      detachment_id} per pair), the same gate (master_sheet_can_edit() AND master_sheet_can_view(), 42501), the same validation and 5000-pair limit, the same lock
--      order ((sheet_row_id, id), FOR NO KEY UPDATE). p_checked_at (required, text) names the check the caller saw: a link is cleared only when it is auto_paired AND
--      its auto_pair_checked_at is exactly that instant (compared under the row lock), so a link re-checked by someone else since, a manual link, an unchecked link
--      or a link replaced since (another id) is never changed. p_only_own (Undo: true) also requires auto_pair_checked_by = the caller, so an Undo clears only the
--      checks its own mark call made. A missing or unparseable p_checked_at is refused (master_sheet_link_bad_input). Appends one audit_log row (op 'unmark_checked')
--      when it changed more than zero links. EXECUTE: authenticated only (PUBLIC, anon revoked).
--      Both functions also require an active account (is_active_user()) in the gate itself, so the active-gate lint can see it (#2120).
--   3. #2807 apply_master_sheet_import: the deadlock with master_sheet_auto_pair is removed. The cycle was: the batch holds the detachments table in SHARE mode
--      (20270113110000, section 2) and then waits for link rows; an import locked those link rows first (step 5) and only later updated detachments (step 8,
--      ROW EXCLUSIVE, which conflicts with SHARE), so each waited for the other (40P01, one aborted). The import now takes
--      LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE as the FIRST lock of the function (after the edit gate and the picks shape check, which only read),
--      before the preview claim, before any master_sheet_runs / master_sheet_links / detachments row lock or write. So: an import that starts while a batch
--      runs waits at that line holding nothing; a batch that starts while an import runs waits at ITS first lock (the SHARE on detachments, taken before any
--      row lock, after only the batch's own reads) holding nothing; two imports do not conflict (ROW EXCLUSIVE with ROW EXCLUSIVE), and they keep
--      ordering their row locks as before. The import never writes master_sheet_runs (it only reads it), so the SHARE lock the batch takes on that table at its
--      end cannot be waited on by an import that holds a lock the batch needs: no cycle remains. The rest of the function is the body of 20270101120000
--      verbatim (no later migration redefines it); only the lock line and its comment are new. The old comment in 20270113110000 describing the cycle
--      stays in that file as history.
--
-- Prod: mark_checked is dropped and re-created inside this one transaction (its grant re-issued; only the page code calls it), apply_master_sheet_import is replaced, and one
-- function is new; no table or column is dropped and no grant is loosened. The page code reads the new jsonb result of mark_checked and calls the new unmark signature, so
-- the schema must be live before the new code: apply this file BEFORE the merge, on the owner's go. Verify: has_function_privilege('authenticated',
-- 'public.master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean)', 'EXECUTE') and no EXECUTE for anon / PUBLIC; the same for
-- master_sheet_mark_auto_pairs_checked(jsonb) (its prorettype is jsonb); pg_get_functiondef of apply_master_sheet_import contains
-- 'LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE' (and keeps its SET statement_timeout / lock_timeout).

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. master_sheet_mark_auto_pairs_checked: one audit row per call that marked something; returns what it marked
-- ---------------------------------------------------------------------------------------------------------------------
-- The return type changes (integer -> jsonb), which CREATE OR REPLACE cannot do: drop it first (the DROP is DO-wrapped, never a top-level statement).
DO $do$
BEGIN
  DROP FUNCTION IF EXISTS public.master_sheet_mark_auto_pairs_checked(jsonb);
END
$do$;
-- admin-tier-ok: master_sheet_mark_auto_pairs_checked — the caller is gated by master_sheet_can_edit() AND master_sheet_can_view() (admin tier inside); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as master_sheet_set_link: super_admin, department_manager, admin), not a role test.
CREATE FUNCTION public.master_sheet_mark_auto_pairs_checked(p_pairs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid   uuid := (SELECT auth.uid());
  v_role  text;
  v_count integer;
  v_done  jsonb;
  v_at    timestamptz := clock_timestamp();  -- taken ONCE on entry: now() is the transaction start, so two marks in one transaction would share an instant and a stale Undo could clear the later check
BEGIN
  -- Edit AND view, as the page's server action requires: an editor restricted from reading Clients must not learn through the returned count which pairs were unchecked.
  IF NOT (coalesce((SELECT public.is_active_user()), false) AND (SELECT public.master_sheet_can_edit()) AND (SELECT public.master_sheet_can_view())) THEN
    RAISE EXCEPTION 'master_sheet: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_pairs IS NULL OR jsonb_typeof(p_pairs) <> 'array' OR jsonb_array_length(p_pairs) > 5000 THEN
    RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
  END IF;
  v_role := CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin'
                 WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'department_manager' = ANY (p.roles)) THEN 'department_manager'
                 ELSE 'admin' END;

  -- One statement: the wanted links (the id the reviewer saw, with its sheet row and site), their link rows locked in THE order set_link / the import / the auto pair use ((sheet_row_id, id)), FOR NO KEY UPDATE (it
  -- does not conflict with the FOR KEY SHARE the auto pair holds on linked namesakes, so the two cannot deadlock on those rows), then the update of exactly the locked rows (an unpair that won the race has deleted its row: nothing to mark).
  -- The updated rows come back (RETURNING) so the audit row names exactly what was marked.
  WITH want AS (
    SELECT DISTINCT (e.value ->> 'id')::uuid AS id, e.value ->> 'sheet_row_id' AS sheet_row_id, (e.value ->> 'detachment_id')::uuid AS detachment_id
      FROM jsonb_array_elements(p_pairs) AS e(value)
     WHERE jsonb_typeof(e.value) = 'object'
       AND jsonb_typeof(e.value -> 'id') = 'string'
       AND jsonb_typeof(e.value -> 'sheet_row_id') = 'string'
       AND jsonb_typeof(e.value -> 'detachment_id') = 'string'
       AND (e.value ->> 'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND (e.value ->> 'detachment_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ), locked AS (
    SELECT l.id FROM public.master_sheet_links l
      JOIN want w ON w.id = l.id AND w.sheet_row_id = l.sheet_row_id AND w.detachment_id = l.detachment_id
     WHERE l.auto_paired AND l.auto_pair_checked_at IS NULL
     ORDER BY l.sheet_row_id, l.id FOR NO KEY UPDATE OF l
  ), upd AS (
    UPDATE public.master_sheet_links l
       SET auto_pair_checked_at = v_at, auto_pair_checked_by = v_uid
     WHERE l.id IN (SELECT id FROM locked) AND l.auto_paired AND l.auto_pair_checked_at IS NULL
    RETURNING l.id, l.sheet_row_id, l.detachment_id
  )
  SELECT count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object('linkId', u.id, 'sheetRowId', u.sheet_row_id, 'detachmentId', u.detachment_id) ORDER BY u.sheet_row_id, u.id), '[]'::jsonb)
    INTO v_count, v_done
    FROM upd u;

  -- The trail lives in the transaction (as master_sheet_set_link's): one event per call that marked at least one link. resource_id stays NULL, a call spans many rows.
  IF v_count > 0 THEN
    INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
    VALUES (v_uid, (SELECT lower(u.email) FROM auth.users u WHERE u.id = v_uid), v_role,
            'detachment.master_sheet.pair', 'master_sheet', NULL,
            jsonb_build_object('op', 'mark_checked', 'count', v_count, 'pairs', v_done, 'source', 'rpc'));
  END IF;
  -- What THIS call changed, for the Undo: the count, the instant it stamped (text, unchanged: microseconds survive, a JS Date would drop them; NULL when nothing changed) and the links.
  RETURN jsonb_build_object('count', v_count, 'checkedAt', CASE WHEN v_count > 0 THEN v_at::text END, 'links', v_done);
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_mark_auto_pairs_checked(jsonb) IS
  'SECURITY DEFINER on purpose: the session has no write grant on master_sheet_links. First statement is master_sheet_can_edit() AND master_sheet_can_view() (42501), which is the whole authorization (the page action requires both); marks the offered automatic links (auto_paired, not yet checked) as checked by the caller and returns {count, checkedAt, links} of exactly what it marked; anything else in the list is ignored. Appends one audit_log row (op mark_checked) when it marked any.';
REVOKE ALL ON FUNCTION public.master_sheet_mark_auto_pairs_checked(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_mark_auto_pairs_checked(jsonb) TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. master_sheet_unmark_auto_pairs_checked: send checked automatic pairs back to review
-- ---------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: master_sheet_unmark_auto_pairs_checked — the caller is gated by master_sheet_can_edit() AND master_sheet_can_view() (admin tier inside); the 'admin' literal in the body is the audit_log.actor_role value it writes (same order as master_sheet_set_link: super_admin, department_manager, admin), not a role test.
CREATE OR REPLACE FUNCTION public.master_sheet_unmark_auto_pairs_checked(p_pairs jsonb, p_checked_at text, p_only_own boolean DEFAULT false)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid   uuid := (SELECT auth.uid());
  v_role  text;
  v_count integer;
  v_done  jsonb;
  v_at    timestamptz;
BEGIN
  IF NOT (coalesce((SELECT public.is_active_user()), false) AND (SELECT public.master_sheet_can_edit()) AND (SELECT public.master_sheet_can_view())) THEN
    RAISE EXCEPTION 'master_sheet: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_pairs IS NULL OR jsonb_typeof(p_pairs) <> 'array' OR jsonb_array_length(p_pairs) > 5000 OR p_checked_at IS NULL THEN
    RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
  END IF;
  -- The check the caller saw, as the text the mark / the page gave (microseconds kept). An unparseable value is a bad input, not a server error.
  BEGIN
    v_at := p_checked_at::timestamptz;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_parameter_value THEN
    RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
  END;
  v_role := CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin'
                 WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'department_manager' = ANY (p.roles)) THEN 'department_manager'
                 ELSE 'admin' END;

  -- Mirror image of master_sheet_mark_auto_pairs_checked: same want list, same lock order and mode, but only links that are automatic AND carry exactly the named check
  -- (instant, and with p_only_own also the caller as checker) are cleared; the predicate is evaluated again on the locked row (the UPDATE), so a check made after the lock wait is never cleared.
  WITH want AS (
    SELECT DISTINCT (e.value ->> 'id')::uuid AS id, e.value ->> 'sheet_row_id' AS sheet_row_id, (e.value ->> 'detachment_id')::uuid AS detachment_id
      FROM jsonb_array_elements(p_pairs) AS e(value)
     WHERE jsonb_typeof(e.value) = 'object'
       AND jsonb_typeof(e.value -> 'id') = 'string'
       AND jsonb_typeof(e.value -> 'sheet_row_id') = 'string'
       AND jsonb_typeof(e.value -> 'detachment_id') = 'string'
       AND (e.value ->> 'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND (e.value ->> 'detachment_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ), locked AS (
    SELECT l.id FROM public.master_sheet_links l
      JOIN want w ON w.id = l.id AND w.sheet_row_id = l.sheet_row_id AND w.detachment_id = l.detachment_id
     WHERE l.auto_paired AND l.auto_pair_checked_at = v_at AND (NOT p_only_own OR l.auto_pair_checked_by IS NOT DISTINCT FROM v_uid)
     ORDER BY l.sheet_row_id, l.id FOR NO KEY UPDATE OF l
  ), upd AS (
    UPDATE public.master_sheet_links l
       SET auto_pair_checked_at = NULL, auto_pair_checked_by = NULL
     WHERE l.id IN (SELECT id FROM locked) AND l.auto_paired AND l.auto_pair_checked_at = v_at AND (NOT p_only_own OR l.auto_pair_checked_by IS NOT DISTINCT FROM v_uid)
    RETURNING l.id, l.sheet_row_id, l.detachment_id
  )
  SELECT count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object('linkId', u.id, 'sheetRowId', u.sheet_row_id, 'detachmentId', u.detachment_id) ORDER BY u.sheet_row_id, u.id), '[]'::jsonb)
    INTO v_count, v_done
    FROM upd u;

  IF v_count > 0 THEN
    INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
    VALUES (v_uid, (SELECT lower(u.email) FROM auth.users u WHERE u.id = v_uid), v_role,
            'detachment.master_sheet.pair', 'master_sheet', NULL,
            jsonb_build_object('op', 'unmark_checked', 'count', v_count, 'pairs', v_done, 'source', 'rpc'));
  END IF;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean) IS
  'SECURITY DEFINER on purpose: the session has no write grant on master_sheet_links. First statement is master_sheet_can_edit() AND master_sheet_can_view() (42501), which is the whole authorization (the page action requires both); sends the offered automatic links that still carry the named check (p_checked_at; with p_only_own also made by the caller) back to review (clears auto_pair_checked_at / _by) and returns how many; anything else in the list is ignored. Appends one audit_log row (op unmark_checked) when it changed any.';
REVOKE ALL ON FUNCTION public.master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean) TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. apply_master_sheet_import: the detachments table lock comes first (#2807)
-- ---------------------------------------------------------------------------------------------------------------------
-- The body below is 20270101120000's apply_master_sheet_import (the latest definition) with ONE addition: step 0, LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE.
-- Order: edit gate; table lock; claim the preview (a second concurrent call blocks here and then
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

  -- 0. THE FIRST lock of the function (#2807): the detachments table in ROW EXCLUSIVE mode, before the preview claim and before any link row is locked or any
  --    write is made. It conflicts with the SHARE lock master_sheet_auto_pair holds on that table for the whole of its call, so an import that starts while a
  --    batch runs waits HERE, holding nothing, until the batch commits (and the batch waits for a running import at its own first lock); two imports do not
  --    conflict (ROW EXCLUSIVE with ROW EXCLUSIVE). Nothing that precedes this line takes a lock a batch can wait on (the edit gate and the picks check only read).
  LOCK TABLE public.detachments IN ROW EXCLUSIVE MODE;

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
