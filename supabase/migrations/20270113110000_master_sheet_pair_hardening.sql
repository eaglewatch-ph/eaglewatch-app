-- 20270113110000_master_sheet_pair_hardening.sql
-- Three follow-ups of the master sheet auto-pairing (20270112100100, already live; that file is not edited, its functions are redefined here with
-- CREATE OR REPLACE and the same signatures, DEFINER / search_path = '' and EXECUTE grants):
--
--   1. #2771 master_sheet_norm_name: the "Mc Do" prefix allowed only `\s*` between "mc" and "do", and Postgres' `\s` is locale-dependent (it did not match
--      U+FEFF, so 'Mc<BOM>Do Harbor' gave 'mc do harbor' here but 'harbor' in the app's normalizeStoreName, whose `\s` includes it). The prefix now
--      uses the SAME explicit whitespace set the function's btrim already uses (what JS \s / String.trim() match), inside the prefix as well as at the ends.
--   2. #2769 master_sheet_auto_pair: the duplicate-name set was computed once before any sheet-row lock wait, so a site renamed / inserted / reactivated
--      as a namesake while the batch waited could still be auto-paired. The call now takes LOCK TABLE public.detachments IN SHARE MODE before it builds the set
--      (after the latest-read check, before any sheet-row lock or insert): a rename, insert, reactivation or termination of ANY site waits until the batch commits
--      (a batch runs well under a second, once a day), so the cached set stays valid through commit and no namesake can appear between a pair's check and the commit.
--      Nothing earlier in the same transaction writes detachments (the caller is one RPC), and SHARE does not conflict with the row locks and FK checks other
--      writers take. The check still locks a linked namesake's link rows (FOR KEY SHARE). One cycle is possible: apply_master_sheet_import holds link rows and then
--      updates detachments, so an import running at the same moment as the batch can deadlock with it (40P01, one of the two is rolled back and retried by the next run / click).
--   3. #2758 master_sheet_links.auto_pair_checked_at / auto_pair_checked_by + master_sheet_mark_auto_pairs_checked(jsonb): staff mark an automatic pair "looks
--      right" and it leaves the page's review list. The list names the link rows (id) the reviewer saw; a link replaced since (unpair + a new auto pair) has another id and is not marked. Gated like master_sheet_set_link (master_sheet_can_edit(), the Clients edit gate with the admin tier inside),
--      authenticated only; it touches only auto_paired links with no checked_at, so a manual link or an already-checked one is never changed. Unpair
--      deletes the link row and a new auto pair is a new row, so a checked state never outlives its link.
--
-- Prod: the functions and columns are additive; the page reads auto_pair_checked_at, so apply it BEFORE the merge, on the owner's go (schema first): the page filters on
-- auto_pair_checked_at on every request, so the code must never run without the column. Everything in this file is additive and safe for the running code. Verify: the two columns exist; master_sheet_norm_name(U&'Mc\FEFFDo Harbor') = 'harbor';
-- has_function_privilege('authenticated', 'public.master_sheet_mark_auto_pairs_checked(jsonb)', 'EXECUTE') and no EXECUTE for anon / PUBLIC;
-- master_sheet_auto_pair / master_sheet_norm_name keep service_role-only EXECUTE.

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. master_sheet_norm_name: the same whitespace set inside the prefix
-- ---------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.master_sheet_norm_name(p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $fn$
  SELECT regexp_replace(btrim(
           regexp_replace(
             -- "sta" / "sto" / "st" as whole words (a following dot goes too) -> santa / santo / saint
             regexp_replace(regexp_replace(regexp_replace(
               replace(
                 -- a leading mcdo / mcdonald's (straight or curly apostrophe); the gap between "mc" and "do" is any run of the whitespace set w.ws
                 regexp_replace(
                   -- drop parentheticals, then trim EXACTLY what JS String.trim() trims (w.ws): btrim's default trims spaces only, and the prefix below is anchored.
                   -- chr() rather than \u escapes: the file is applied verbatim.
                   btrim(regexp_replace(lower(coalesce(p_name, '')), '\([^)]*\)', ' ', 'g'), w.ws),
                   '^mc[' || w.ws || ']*do(nald[''’]?s)?(?![a-z0-9_])', ' '),
                 '&', ' and '),
               '(?<![a-z0-9_])sta(?![a-z0-9_])\.?', 'santa', 'g'),
               '(?<![a-z0-9_])sto(?![a-z0-9_])\.?', 'santo', 'g'),
               '(?<![a-z0-9_])st(?![a-z0-9_])\.?', 'saint', 'g'),
             '[^a-z0-9]+', ' ', 'g')),
         '\s+', ' ', 'g')
    -- tab, LF, VT, FF, CR, space, NBSP, the Unicode spaces, line / paragraph separators, BOM
    FROM (SELECT chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760)
                 || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202)
                 || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279) AS ws) w
$fn$;
COMMENT ON FUNCTION public.master_sheet_norm_name(text) IS
  'SQL twin of normalizeStoreName (lib/mcdo-stores/match.ts) for the write-time exact-match re-check in master_sheet_auto_pair. Internal helper, no session grant.';
REVOKE ALL ON FUNCTION public.master_sheet_norm_name(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_norm_name(text) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. master_sheet_auto_pair: namesake re-check at write time
-- ---------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.master_sheet_auto_pair(p_run_id uuid, p_pairs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_latest uuid;
  v_pair   record;
  v_sid    text;
  v_det    uuid;
  v_rows   integer;
  v_live   boolean;
  v_slash  boolean;
  v_status text;
  v_name   text;
  v_norm   text;
  v_dupes  text[];
  v_ns     bigint;
  v_locked bigint;
  v_audit  jsonb := '[]'::jsonb;
  v_done   jsonb := '[]'::jsonb;
BEGIN
  -- Not a session function: the service role is the only caller (EXECUTE below). Nothing to authorise per user.
  IF p_run_id IS NULL OR p_pairs IS NULL OR jsonb_typeof(p_pairs) <> 'array' THEN
    RETURN '[]'::jsonb;
  END IF;
  -- Fresh snapshot per statement is what makes the checks after a lock wait see what the writer ahead of us committed (as master_sheet_set_link).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'master_sheet_link_isolation' USING ERRCODE = 'P0001';
  END IF;

  -- The run the pairs were decided on must still be the latest successful read (set_link's latest-read rule): a newer read supersedes it.
  SELECT r.id INTO v_latest FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1;
  IF v_latest IS DISTINCT FROM p_run_id THEN
    RETURN '[]'::jsonb;
  END IF;

  -- Serialise with every writer of detachment names / status / existence until this call commits (SHARE conflicts with the ROW EXCLUSIVE of an INSERT / UPDATE /
  -- DELETE and not with row locks or FK checks): taken before any row lock, the set or an insert, so the set below stays true for every pair up to the commit.
  LOCK TABLE public.detachments IN SHARE MODE;

  -- Normalised names held by more than one non-terminated detachment (any link state), computed ONCE per call: a pair whose name is not in this set has no
  -- namesake at all, so the per-pair namesake scan below (a non-inlinable regex function over every detachment) runs only for the few names that are.
  SELECT coalesce(array_agg(n.nn), '{}'::text[]) INTO v_dupes
    FROM (SELECT public.master_sheet_norm_name(d.name) AS nn FROM public.detachments d WHERE d.status <> 'terminated'
           GROUP BY 1 HAVING count(*) > 1) n;

  FOR v_pair IN
    SELECT e.value AS pair
      FROM jsonb_array_elements(p_pairs) AS e(value)
     WHERE jsonb_typeof(e.value) = 'object'
       AND jsonb_typeof(e.value -> 'sheet_row_id') = 'string'
       AND jsonb_typeof(e.value -> 'detachment_id') = 'string'
       AND jsonb_typeof(e.value -> 'detachment_name') = 'string'
       AND (e.value ->> 'detachment_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND btrim(e.value ->> 'sheet_row_id') <> ''
     ORDER BY e.value ->> 'sheet_row_id', e.value ->> 'detachment_id'
  LOOP
    v_sid := v_pair.pair ->> 'sheet_row_id';
    v_det := (v_pair.pair ->> 'detachment_id')::uuid;

    -- Same two lock steps as master_sheet_set_link, each its own statement so the checks below read AFTER the wait.
    PERFORM pg_advisory_xact_lock(hashtextextended('master_sheet_link|' || v_sid, 0));
    PERFORM 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = v_sid ORDER BY l.sheet_row_id, l.id FOR UPDATE;

    -- The Row ID is held exactly once in that read, on a live row whose name has no slash (a combined row is never paired automatically).
    SELECT count(*), bool_and(s.is_live), bool_or(position('/' in s.name) > 0)
      INTO v_rows, v_live, v_slash
      FROM public.master_sheet_rows s
     WHERE s.run_id = p_run_id AND s.sheet_row_id = v_sid;
    IF v_rows <> 1 OR NOT coalesce(v_live, false) OR coalesce(v_slash, true) THEN
      CONTINUE;
    END IF;
    -- The row has no link and no skip at all.
    IF EXISTS (SELECT 1 FROM public.master_sheet_links l WHERE l.sheet_row_id = v_sid) THEN
      CONTINUE;
    END IF;
    -- The detachment exists, is not terminated and is not linked to any sheet row.
    -- FOR SHARE: a rename (an UPDATE) waits for this call, so the name read here is the name that is written against.
    SELECT d.status, d.name INTO v_status, v_name FROM public.detachments d WHERE d.id = v_det FOR SHARE;
    IF NOT FOUND OR v_status = 'terminated' THEN
      CONTINUE;
    END IF;
    -- The match was made on the app-side NAME the caller offers: it must still be this detachment's exact name, and the target must still be the ONLY
    -- live, unlinked detachment whose name normalises to the offered one (master_sheet_norm_name = normalizeStoreName, the app's own rule: a renamed or new
    -- namesake such as "Harbor (Annex)" next to "Harbor" makes the match ambiguous). An empty normalised name is never exact.
    IF v_name IS DISTINCT FROM (v_pair.pair ->> 'detachment_name') THEN
      CONTINUE;
    END IF;
    v_norm := public.master_sheet_norm_name(v_name);
    IF v_norm = '' THEN
      CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM public.master_sheet_links l WHERE l.detachment_id = v_det) THEN
      CONTINUE;
    END IF;
    -- Staff removed this very pair from an automatic link before.
    IF EXISTS (SELECT 1 FROM public.master_sheet_auto_pair_blocks b WHERE b.sheet_row_id = v_sid AND b.detachment_id = v_det) THEN
      CONTINUE;
    END IF;

    -- Namesake check, now that every lock for this pair is held and just before the link is written. The detachments table is share-locked since the top of the
    -- call, so the set cannot have changed (no rename / insert / reactivation can commit before this call does).
    IF v_norm = ANY (v_dupes) THEN
      -- A namesake that is linked is excluded from the ambiguity, so its link must stay until this call commits: an unpair (a DELETE under another sheet row's lock)
      -- would otherwise make this pair ambiguous after the fact. The namesake's link row is locked FOR KEY SHARE (it still blocks an unpair's DELETE, but not the
      -- mark-checked update), in (sheet_row_id, id) order, and the acceptance rests on the rows ACTUALLY locked: the namesake count and the locked-link count come from
      -- ONE statement, so a link that committed (or was deleted) between two statements can never count as locked when it was not. The pair is accepted only when every
      -- namesake has a locked link (a link row is unique per detachment); a namesake whose link was just deleted or is not committed leaves the counts apart and the pair is skipped.
      -- Names and statuses are stable under the detachments table lock taken at the top of the call.
      SELECT (SELECT count(*) FROM public.detachments o
               WHERE o.id <> v_det AND o.status <> 'terminated' AND public.master_sheet_norm_name(o.name) = v_norm),
             (SELECT count(*) FROM (SELECT ol.id FROM public.master_sheet_links ol JOIN public.detachments o ON o.id = ol.detachment_id
                                     WHERE o.id <> v_det AND o.status <> 'terminated' AND public.master_sheet_norm_name(o.name) = v_norm
                                     ORDER BY ol.sheet_row_id, ol.id FOR KEY SHARE OF ol) locked)
        INTO v_ns, v_locked;
      IF v_ns <> v_locked THEN
        CONTINUE;
      END IF;
    END IF;

    -- The checks above read after the lock waits; a read published meanwhile supersedes the one these pairs were decided on.
    IF (SELECT r.id FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1) IS DISTINCT FROM p_run_id THEN
      RAISE EXCEPTION 'master_sheet_run_stale' USING ERRCODE = 'P0001';
    END IF;

    BEGIN
      INSERT INTO public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, paired_by, auto_paired)
      VALUES (v_sid, v_det, NULL, NULL, true);
      v_done := v_done || jsonb_build_array(jsonb_build_object('sheet_row_id', v_sid, 'detachment_id', v_det));
      v_audit := v_audit || jsonb_build_array(jsonb_build_object('sheetRowId', v_sid, 'detachmentId', v_det));
    EXCEPTION WHEN unique_violation THEN
      -- A person paired this detachment to another row between our check and the insert: theirs stands, this pair is skipped.
      NULL;
    END;
  END LOOP;

  -- The audit row commits with the links (the same table and columns master_sheet_set_link writes): one event per call that wrote at least one pair.
  IF jsonb_array_length(v_done) > 0 THEN
    INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
    VALUES (NULL, NULL, 'system', 'detachment.master_sheet.auto_pair', 'master_sheet', p_run_id::text,
            jsonb_build_object('runId', p_run_id, 'count', jsonb_array_length(v_done), 'pairs', v_audit));
  END IF;

  -- Last check, after every write and so after every lock wait (the insert's FK, the audit insert): same last check as master_sheet_set_link, but with the runs
  -- table locked first. SHARE conflicts with the ROW EXCLUSIVE of a publishing UPDATE / new run insert, so a read cannot be published between this check and the
  -- commit (it waits for this call, and then simply supersedes the pairs); one that was publishing already is waited for and seen by the check.
  IF jsonb_array_length(v_done) > 0 THEN
    LOCK TABLE public.master_sheet_runs IN SHARE MODE;
  END IF;
  IF jsonb_array_length(v_done) > 0
     AND (SELECT r.id FROM public.master_sheet_runs r WHERE r.outcome = 'ok' ORDER BY r.run_seq DESC LIMIT 1) IS DISTINCT FROM p_run_id THEN
    RAISE EXCEPTION 'master_sheet_run_stale' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_done;
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_auto_pair(uuid, jsonb) IS
  'SECURITY DEFINER on purpose: the session has no write grant on master_sheet_links and the blocks table admits no session. Service role only (the daily check, which decides the exact pairs in the app). Re-checks every rule of master_sheet_set_link pair plus no-slash and not-blocked; a failing pair is skipped, never raised; returns the pairs it actually wrote as a jsonb array of {sheet_row_id, detachment_id}, so the audit records what was written and not what was offered.';
REVOKE ALL ON FUNCTION public.master_sheet_auto_pair(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_auto_pair(uuid, jsonb) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. "Looks right": a checked state on automatic links
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.master_sheet_links ADD COLUMN IF NOT EXISTS auto_pair_checked_at timestamptz;
ALTER TABLE public.master_sheet_links ADD COLUMN IF NOT EXISTS auto_pair_checked_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS master_sheet_links_auto_pair_checked_by_idx ON public.master_sheet_links (auto_pair_checked_by);
-- Only an automatic link carries a checked state (a manual link has nothing to review).
DO $chk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.master_sheet_links'::regclass AND conname = 'master_sheet_links_checked_is_auto') THEN
    ALTER TABLE public.master_sheet_links ADD CONSTRAINT master_sheet_links_checked_is_auto
      CHECK (auto_pair_checked_at IS NULL OR auto_paired);
  END IF;
END
$chk$;
COMMENT ON COLUMN public.master_sheet_links.auto_pair_checked_at IS
  'When staff marked this automatic pair "looks right" (master_sheet_mark_auto_pairs_checked); NULL = still to review. Only automatic links carry it; an unpair deletes the row, so a re-pair starts unchecked.';
COMMENT ON COLUMN public.master_sheet_links.auto_pair_checked_by IS
  'Who marked this automatic pair checked (NULL when unchecked or the person has been deleted).';

-- master_sheet_mark_auto_pairs_checked: marks the offered (sheet_row_id, detachment_id) pairs checked; returns how many it marked. The caller is gated by
-- master_sheet_can_edit() AND master_sheet_can_view() (the page action requires both). A pair that is not an automatic link, is already checked or no longer exists is ignored (a stale page marks nothing it
-- did not show, and "Mark all" only sends what the page listed, so a pair the check made meanwhile stays unchecked).
CREATE OR REPLACE FUNCTION public.master_sheet_mark_auto_pairs_checked(p_pairs jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid   uuid := (SELECT auth.uid());
  v_count integer;
BEGIN
  -- Edit AND view, as the page's server action requires: an editor restricted from reading Clients must not learn through the returned count which pairs were unchecked.
  IF NOT ((SELECT public.master_sheet_can_edit()) AND (SELECT public.master_sheet_can_view())) THEN
    RAISE EXCEPTION 'master_sheet: not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_pairs IS NULL OR jsonb_typeof(p_pairs) <> 'array' OR jsonb_array_length(p_pairs) > 5000 THEN
    RAISE EXCEPTION 'master_sheet_link_bad_input' USING ERRCODE = 'P0001';
  END IF;

  -- One statement: the wanted links (the id the reviewer saw, with its sheet row and site), their link rows locked in THE order set_link / the import / the auto pair use ((sheet_row_id, id)), FOR NO KEY UPDATE (it
  -- does not conflict with the FOR KEY SHARE the auto pair holds on linked namesakes, so the two cannot deadlock on those rows), then the update of exactly the locked rows (an unpair that won the race has deleted its row: nothing to mark).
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
  )
  UPDATE public.master_sheet_links l
     SET auto_pair_checked_at = now(), auto_pair_checked_by = v_uid
   WHERE l.id IN (SELECT id FROM locked) AND l.auto_paired AND l.auto_pair_checked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_mark_auto_pairs_checked(jsonb) IS
  'SECURITY DEFINER on purpose: the session has no write grant on master_sheet_links. First statement is master_sheet_can_edit() AND master_sheet_can_view() (42501), which is the whole authorization (the page action requires both); marks the offered automatic links (auto_paired, not yet checked) as checked by the caller and returns how many; anything else in the list is ignored.';
REVOKE ALL ON FUNCTION public.master_sheet_mark_auto_pairs_checked(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_mark_auto_pairs_checked(jsonb) TO authenticated;
