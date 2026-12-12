-- 20270112100100_master_sheet_auto_pair.sql
-- Master sheet check: the daily check pairs STRICT exact name matches by itself (before it compares), so it compares something even when
-- staff have not confirmed any pair.
--
--   * master_sheet_links.auto_paired (default false): a link written by master_sheet_auto_pair has paired_by NULL and auto_paired true.
--   * master_sheet_auto_pair_blocks: a (sheet row, detachment) pair staff removed from an AUTO link. An AFTER DELETE trigger on
--     master_sheet_links fills it, so the check never pairs that pair again the next morning. A person can still pair it by hand through
--     master_sheet_set_link (the blocks only stop the automatic pairing).
--   * master_sheet_auto_pair(run, pairs): SECURITY DEFINER, service role only (the cron and "Check now" call it with the admin client; no session
--     can). The app decides which pairs are exact (suggestPairs); this function re-checks every rule master_sheet_set_link's `pair` enforces, plus
--     "the sheet row name has no slash" and "not blocked", and SKIPS (never raises for) any pair that fails one, so the rest still pair.
--     Same locking as set_link: advisory lock 'master_sheet_link|<row>', then the row's link rows ORDER BY (sheet_row_id, id) FOR UPDATE. The
--     pairs are walked in sheet_row_id order, so two callers cannot wait on each other's rows.
--
--     It returns the pairs it actually wrote (jsonb array of {sheet_row_id, detachment_id}). Each offered pair carries the app-side detachment_name the exact
--     match was made on; it is skipped unless the detachment's current name is exactly that, its normalised name (master_sheet_norm_name, the SQL twin of the
--     app's normalizeStoreName) is not empty, and no OTHER non-terminated, UNLINKED detachment has the same normalised name. When it wrote at least one pair
--     it also writes ONE audit_log row (actor 'system', action detachment.master_sheet.auto_pair, metadata runId / count / pairs), in the same transaction as the links.
--
--     A pair is written only while p_run_id is still the latest successful read: that is re-checked after the row locks are taken and again after the last
--     write, and a read published meanwhile raises master_sheet_run_stale, which rolls the whole call back (as set_link's last check does).
--
--     Locks beyond set_link's (both held to commit): (1) the link rows of a LINKED namesake are locked FOR SHARE, so an unpair of that namesake cannot make an
--     already-written pair ambiguous before the call commits; (2) once at least one pair is written, the runs table is locked IN SHARE MODE just before the last
--     stale check (it conflicts with the ROW EXCLUSIVE of a publishing read), so no read can be published between that check and the commit.
--
--     Speed: the normalised names held by more than one non-terminated detachment are computed ONCE per call (one master_sheet_norm_name per detachment); only a
--     pair whose name is in that set pays the per-pair namesake scan. Measured on a local stack, 500 offered pairs x 600 detachments (100 of the names shared by
--     two detachments): about 0.7 s for the whole call (665-740 ms over three runs), against the service role's 8 s statement cap.
--
-- master_sheet_set_link is NOT changed. Prod: only on the owner's explicit go for this migration, BEFORE the code merges (schema first): the
-- Master sheet page filters on master_sheet_links.auto_paired, so the column must exist before the page deploys. The migration only adds a column,
-- a table, a trigger and two functions (the definer master_sheet_auto_pair, the helper master_sheet_norm_name) plus the trigger's own function, so applying it
-- early changes nothing for the running code. Verify: the column, the blocks table, master_sheet_norm_name('Mc Do Harbor (Annex)') = 'harbor' (and a tab-led
-- name gives the same), and has_function_privilege('service_role', 'public.master_sheet_auto_pair(uuid, jsonb)', 'EXECUTE') and
-- has_function_privilege('service_role', 'public.master_sheet_norm_name(text)', 'EXECUTE'), with no EXECUTE for anon / authenticated on either.

SET LOCAL lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Which links the check wrote
-- ---------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.master_sheet_links ADD COLUMN IF NOT EXISTS auto_paired boolean NOT NULL DEFAULT false;
-- master_sheet_set_link is no longer the only writer of the links: master_sheet_auto_pair (the daily check) is the second.
COMMENT ON TABLE public.master_sheet_links IS
  'Sheet Row ID <-> detachment. One sheet row can link several detachments (a combined row); a detachment links to at most one sheet row (UNIQUE detachment_id). A skip is detachment_id NULL + skip_reason, once per row, never next to a site. Written only by master_sheet_set_link (people; paired_by is the person) and master_sheet_auto_pair (the daily check; auto_paired = true, paired_by NULL).';
COMMENT ON COLUMN public.master_sheet_links.auto_paired IS
  'true = written by master_sheet_auto_pair (the daily check paired an exact name match; paired_by is NULL). Removing such a link blocks the pair from being auto-paired again.';

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. Removed auto links are never auto-paired again
-- ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.master_sheet_auto_pair_blocks (
  sheet_row_id  text NOT NULL,
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  blocked_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sheet_row_id, detachment_id)
);
COMMENT ON TABLE public.master_sheet_auto_pair_blocks IS
  'Pairs staff removed from an automatic link; master_sheet_auto_pair skips them. Filled by the master_sheet_links AFTER DELETE trigger; a person can still pair them by hand.';
ALTER TABLE public.master_sheet_auto_pair_blocks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.master_sheet_auto_pair_blocks FROM PUBLIC, anon, authenticated, service_role;
-- table-grant-ok: master_sheet_auto_pair_blocks — read and written only by the two definer functions below (they run as the owner); no session role needs it. The service role keeps the table grants for an owner-run clean-up.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.master_sheet_auto_pair_blocks TO service_role;

CREATE OR REPLACE FUNCTION public.master_sheet_links_block_removed_auto()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  -- DEFINER on purpose: the table has RLS on and no write policy, so an invoker trigger would write zero rows under a session's own RLS.
  INSERT INTO public.master_sheet_auto_pair_blocks (sheet_row_id, detachment_id)
  VALUES (OLD.sheet_row_id, OLD.detachment_id)
  ON CONFLICT (sheet_row_id, detachment_id) DO NOTHING;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION public.master_sheet_links_block_removed_auto() IS
  'SECURITY DEFINER trigger function: after an automatic link is deleted, remembers (sheet row, detachment) so the check does not pair it again.';
REVOKE ALL ON FUNCTION public.master_sheet_links_block_removed_auto() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS master_sheet_links_block_removed_auto ON public.master_sheet_links;
CREATE TRIGGER master_sheet_links_block_removed_auto
  AFTER DELETE ON public.master_sheet_links
  FOR EACH ROW
  WHEN (OLD.auto_paired AND OLD.detachment_id IS NOT NULL)
  EXECUTE FUNCTION public.master_sheet_links_block_removed_auto();

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. master_sheet_auto_pair
-- ---------------------------------------------------------------------------------------------------------------------
-- The SQL twin of normalizeStoreName (lib/mcdo-stores/match.ts), which suggestPairs uses to decide that a name is "exact": the write-time re-check in
-- master_sheet_auto_pair must call two names the same exactly when the app does. Parity is pinned by ONE fixture list
-- (lib/master-sheet/__tests__/fixtures/norm-name-parity.json): vitest asserts normalizeStoreName on it, pgTAP asserts this function on the same rows.
-- Internal helper: nothing but the definer function below calls it.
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
                 -- a leading mcdo / mcdonald's (straight or curly apostrophe)
                 regexp_replace(
                   -- drop parentheticals, then trim EXACTLY what JS String.trim() trims (tab, LF, VT, FF, CR, space, NBSP, the Unicode spaces, line/paragraph
                   -- separators, BOM): btrim's default trims spaces only, and the prefix below is anchored. chr() rather than \u escapes: the file is applied verbatim.
                   btrim(regexp_replace(lower(coalesce(p_name, '')), '\([^)]*\)', ' ', 'g'),
                         chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760)
                         || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202)
                         || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)),
                   '^mc\s*do(nald[''’]?s)?(?![a-z0-9_])', ' '),
                 '&', ' and '),
               '(?<![a-z0-9_])sta(?![a-z0-9_])\.?', 'santa', 'g'),
               '(?<![a-z0-9_])sto(?![a-z0-9_])\.?', 'santo', 'g'),
               '(?<![a-z0-9_])st(?![a-z0-9_])\.?', 'saint', 'g'),
             '[^a-z0-9]+', ' ', 'g')),
         '\s+', ' ', 'g')
$fn$;
COMMENT ON FUNCTION public.master_sheet_norm_name(text) IS
  'SQL twin of normalizeStoreName (lib/mcdo-stores/match.ts) for the write-time exact-match re-check in master_sheet_auto_pair. Internal helper, no session grant.';
REVOKE ALL ON FUNCTION public.master_sheet_norm_name(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.master_sheet_norm_name(text) TO service_role;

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
    IF v_norm = ANY (v_dupes) THEN
      -- A namesake that is linked is excluded from the ambiguity, so its link must stay until this call commits: an unpair (a DELETE under another sheet row's lock)
      -- would otherwise make this pair ambiguous after the fact. FOR SHARE on those link rows, in (sheet_row_id, id) order, its own statement so the check below
      -- reads after any wait.
      PERFORM 1 FROM public.master_sheet_links ol JOIN public.detachments o ON o.id = ol.detachment_id
               WHERE o.id <> v_det AND o.status <> 'terminated' AND public.master_sheet_norm_name(o.name) = v_norm
               ORDER BY ol.sheet_row_id, ol.id FOR SHARE OF ol;
      IF EXISTS (SELECT 1 FROM public.detachments o
                  WHERE o.id <> v_det AND o.status <> 'terminated' AND public.master_sheet_norm_name(o.name) = v_norm
                    AND NOT EXISTS (SELECT 1 FROM public.master_sheet_links ol WHERE ol.detachment_id = o.id)) THEN
        CONTINUE;
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM public.master_sheet_links l WHERE l.detachment_id = v_det) THEN
      CONTINUE;
    END IF;
    -- Staff removed this very pair from an automatic link before.
    IF EXISTS (SELECT 1 FROM public.master_sheet_auto_pair_blocks b WHERE b.sheet_row_id = v_sid AND b.detachment_id = v_det) THEN
      CONTINUE;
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
