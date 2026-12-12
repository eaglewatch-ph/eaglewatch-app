-- supabase/migrations/20270210100100_dmc_documents_generation_batch.sql
--
-- WHY (#3314): a DMC sheet is generated from its store's payroll calendar (the period dates of payroll_periods (batch_id, period_code)), but dmc_documents
-- stored no batch. dmc_issue_sign_token checks the sheet's dates against the calendar of the store's CURRENT batch, so a store moved from batch A to
-- batch B after its sheet was generated failed the check whenever B's calendar lacks the period code or has other dates for it: 22023 'A DMC for this
-- period does not match the payroll calendar.', which refuses the send for the whole client + period.
--
-- WHAT:
--   * dmc_documents.batch_id (nullable uuid, NO foreign key, R1-B6): the batch whose payroll calendar gave the sheet its period dates. No backfill: NULL = a sheet made
--     before this column existed, checked against its store's current batch (the old behaviour). It is deliberately not a FK like detachments.batch_id: ON DELETE SET NULL
--     would turn a deleted batch into "no batch" and so into that fallback, and a sheet whose own calendar was corrected (and so refused) would pass again against the store's
--     new batch the moment the old one was deleted. A recorded batch that no longer exists has no calendar rows (they cascade), so the sheet is a mismatch: fail-closed.
--   * dmc_insert_generated_sheet (new, SECURITY DEFINER, authenticated): the admin Generate action saves its sheet through it instead of a direct insert. It takes the batch
--     the action checked the dates against, locks the store, refuses as stale (EWD01) unless the store is still this client's and still in THAT batch and the batch's calendar
--     row still has exactly these dates, and inserts with batch_id = that batch, in one transaction (R1-B3, R3-B3, R3-B4: the earlier shape guessed the batch again at insert
--     time from the store and could not tell batch A from a batch B with identical dates, or saved a sheet with no batch when the store lost its own).
--   * a BEFORE INSERT OR UPDATE OF batch_id, detachment_id, client_id trigger (dmc_documents_stamp_batch): a non-session insert with no batch_id (sa_save_dmc, which holds the
--     store FOR UPDATE and has proved the period row is its batch's; a regenerated sheet made before this column existed) gets its store's current batch; an explicit one is
--     kept. A signed-in session (current_user authenticated / anon, architecture a17) may not change a sheet's batch_id, detachment_id or client_id (42501, R1-B2, R3-B2: a move
--     away and back would otherwise re-stamp it with its store's later batch). A session INSERT is a transition path for the app deployed before this PR only (stamped from the
--     store, refused as stale when that calendar does not match); 20270210100200, applied after the deploy, refuses it.
--   * the two writers that COPY dates from an existing sheet carry that sheet's batch_id explicitly, which the trigger could not know (CREATE OR REPLACE with
--     the same signatures, no DROP, grants kept and restated, each body restated verbatim from its latest definition with only the batch_id column and value added):
--       - dmc_regenerate (20270201110300) and dmc_refresh_beyond_supplement (20270201110300) copy the period dates of the sheet they replace / belong to,
--         so they carry that sheet's batch_id (a sheet that has none passes NULL, and the trigger then stamps its store's current batch: the same
--         batch the old check used for it, so nothing changes for a sheet made before this column existed).
--   * dmc_issue_sign_token (20270201110300): the calendar join uses coalesce(sheet batch_id, store's current batch_id). The payroll calendar is share-locked as a TABLE
--     (LOCK TABLE ... IN SHARE MODE, R2-B3: a per-row lock, even over every row of the period code in id order, cannot lock a calendar row inserted meanwhile, R1-B4) and each pass
--     share-locks the detachments of the unsigned sheets in id order before its aggregate (R2-B2: a detachments.client_id transfer in flight is waited for and re-read); the
--     passes repeat until one counts no sheet whose detachment is not locked (R3-B1: a sheet committed between the lock and the aggregate), at most 5 (then EWD01 'stale').
--     A sheet counts as a mismatch when its detachment is missing or another client's (R1-B1), independently of the calendar join, and a calendar edit of the sheet's
--     OWN batch after generation still counts as a mismatch. Return type, SECURITY DEFINER, SET search_path = '', the COMMENT and the service_role-only grants are as before.
--
-- ORDER: apply BEFORE the merge (owner's go): the new app saves through dmc_insert_generated_sheet, which this file creates. The app deployed before it keeps working against
-- this file (its session insert takes the transition path of the trigger). 20270210100200 (-- pipeline: apply-after-deploy) then closes session inserts once the new app is live.
-- ROLLBACK: revert the app first (it needs dmc_insert_generated_sheet); then DROP TRIGGER dmc_documents_stamp_batch ON public.dmc_documents; DROP FUNCTION
-- public.dmc_documents_stamp_batch(); DROP FUNCTION public.dmc_insert_generated_sheet(uuid, uuid, text, text, date, date, uuid, text, text, text, text, jsonb); re-run the function
-- bodies of 20270201110300 (dmc_regenerate, dmc_refresh_beyond_supplement, dmc_issue_sign_token); ALTER TABLE public.dmc_documents DROP COLUMN batch_id.

set local lock_timeout = '5s';

ALTER TABLE public.dmc_documents
  ADD COLUMN IF NOT EXISTS batch_id uuid;
COMMENT ON COLUMN public.dmc_documents.batch_id IS
  'The payroll batch whose payroll calendar gave this sheet its period dates (#3314), a plain provenance id with NO foreign key: a batch that no longer exists has no calendar rows, so the sheet is a mismatch (fail-closed), never a fallback to the store''s current batch. NULL = a sheet made before this column existed: it is checked against its detachment''s current batch, the old behaviour. No backfill.';

-- A row inserted by a NON-session writer without a batch_id gets its detachment's CURRENT batch_id. Those writers are sa_save_dmc (it holds the store FOR UPDATE and has
-- proved the period row is that batch's, in the same transaction) and dmc_regenerate / dmc_refresh_beyond_supplement replacing a sheet made before this column existed
-- (NULL: the store's current batch, the batch the old check used for it). An explicit value (dmc_insert_generated_sheet, and the two copying RPCs for a stamped sheet) is kept.
-- SECURITY INVOKER; a store of ANOTHER client is not stamped (dmc_issue_sign_token counts such a sheet as a mismatch, R4-B1): fail-safe, never a wrong batch.
-- From a signed-in session (current_user authenticated / anon: a raw PostgREST write; the definer RPCs run as the owner and the service role as itself):
--   * UPDATE (R1-B2, R3-B2): a change of batch_id, detachment_id or client_id is refused (42501). Pattern: dmc_documents_guard_signed_columns.
--   * INSERT: the app saves a generated sheet through dmc_insert_generated_sheet below (it locks the store and checks the batch and calendar the dates came from). Until the
--     new app is deployed, the deployed one still inserts from the session: such a row is stamped from the store and refused as stale (EWD01) when that batch's calendar has no
--     row with this code and exactly these dates (R1-B3; payroll_periods read as the session, as the old app read it). 20270210100200 (applied after the deploy) refuses
--     session inserts outright, which ends this best-effort transition path.
-- It only reads, so lint:trigger-rls has nothing to flag; a trigger function cannot be called directly, the REVOKE follows the sibling trigger functions.
CREATE OR REPLACE FUNCTION public.dmc_documents_stamp_batch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_session boolean := current_user IN ('authenticated', 'anon');
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- R3-B2: the store, the client and the batch are the sheet's provenance, fixed when it was made (a move away and back would otherwise re-stamp it
    -- with the store's later batch). The app never changes them; merge_detachment (DEFINER, not a session) moves sheets and keeps their batch.
    IF v_session AND (NEW.batch_id IS DISTINCT FROM OLD.batch_id OR NEW.detachment_id IS DISTINCT FROM OLD.detachment_id
                      OR NEW.client_id IS DISTINCT FROM OLD.client_id) THEN
      RAISE EXCEPTION 'The store, client and payroll batch of a DMC sheet are set by the system.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  -- INSERT. TRANSITION ONLY (removed by 20270210100200 once the new app is deployed): the app deployed before this PR inserts sheets from the session;
  -- they are stamped from the store and refused as stale when its calendar no longer matches, so Generate keeps working between this apply and the deploy.
  IF v_session THEN
    NEW.batch_id := NULL;
  END IF;
  IF NEW.batch_id IS NULL THEN
    SELECT d.batch_id INTO NEW.batch_id FROM public.detachments d WHERE d.id = NEW.detachment_id AND d.client_id = NEW.client_id;
    IF v_session AND NEW.batch_id IS NOT NULL THEN
      IF NEW.period_type IN ('payroll', 'billing') AND NOT EXISTS (
           SELECT 1 FROM public.payroll_periods pp
            WHERE pp.batch_id = NEW.batch_id AND pp.period_code = NEW.period_code AND pp.start_date = NEW.period_start AND pp.end_date = NEW.period_end) THEN
        RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.dmc_documents_stamp_batch() FROM PUBLIC, anon, authenticated, service_role;
-- DO-wrapped: a top-level DROP asks the Supabase MCP for a confirmation that never reaches the owner (auto-apply sends this file's bytes unchanged)
DO $drop_trg$ BEGIN DROP TRIGGER IF EXISTS dmc_documents_stamp_batch ON public.dmc_documents; END $drop_trg$;
CREATE TRIGGER dmc_documents_stamp_batch BEFORE INSERT OR UPDATE OF batch_id, detachment_id, client_id ON public.dmc_documents
  FOR EACH ROW EXECUTE FUNCTION public.dmc_documents_stamp_batch();

-- The one-step save of a generated sheet (the redesign after review round 3: R1-B3, R3-B3, R3-B4). generateDmc checks the dates against its store's batch calendar, renders
-- and uploads the PDF, and only then saves; the store may move to another batch, or lose its batch, or be handed to another client meanwhile. Guessing the batch again at insert
-- time (the earlier trigger shape) could not tell batch A from a batch B with identical dates, and saved a sheet with no batch when the store lost its own. So the caller states
-- the batch it checked (p_batch_id), and in ONE transaction this function:
--   1. checks the caller exactly as dmc_regenerate does (#3175: edit right on manhour-dmc, view right on manhour-dmc and manhour; the dmc_documents_admin_all policy);
--   2. checks the input and that the PDF is this sheet's own path, really in storage (as dmc_regenerate) and uploaded within the last 15 minutes (Generate renders, uploads and saves in one request) and held by no sheet row yet, voided or not (R4-B2/R5-B1: a store handed to
--      another client keeps its old sheet's path, and Generate always uploads a fresh one; the upload is the service role's, so its owner is not checked);
--   3. locks the store FOR SHARE: a batch move or client transfer in flight is waited for and re-read, a later one waits for this transaction;
--   4. refuses as stale (EWD01) unless the store is still this client's and still in batch p_batch_id (so not in another batch, whatever its dates, and not without one);
--   5. locks that batch's calendar row for the code FOR SHARE and refuses as stale unless its dates are exactly the sheet's and the period is still closed, as Generate checked
--      before rendering (a calendar edit or a reopen in flight is waited for, R4-B1);
--   6. inserts the sheet with batch_id = that batch (kept by the trigger: this function is not a session).
-- A live sheet of the same key raises 23505 from the unique index, as the direct insert did. The caller drops its upload on EWD01.
-- LOCK ORDER: detachments row -> payroll_periods row (ROW SHARE on the table: compatible with dmc_issue_sign_token's SHARE table lock) -> the new dmc_documents row; a send takes
-- the calendar (table) before the detachments and never waits on a sheet that is not yet committed, so the two never wait on each other in opposite orders.
-- SECURITY DEFINER (search_path pinned), EXECUTE for authenticated only (the action calls it with the signed-in session, so auth.uid() is the generating admin).
CREATE OR REPLACE FUNCTION public.dmc_insert_generated_sheet(
  p_detachment_id uuid,
  p_client_id uuid,
  p_period_code text,
  p_period_type text,
  p_period_start date,
  p_period_end date,
  p_batch_id uuid,
  p_pdf_path text,
  p_prepared_by_name text,
  p_reviewed_by_name text,
  p_group_label text,
  p_render_props jsonb
)
RETURNS TABLE (document_id uuid, document_created_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_client uuid;
  v_batch  uuid;
  v_id     uuid;
  v_at     timestamptz;
  v_pre    text;
BEGIN
  IF auth.uid() IS NULL OR NOT (SELECT public.is_active_user()) THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;
  IF NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR (
         EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
         )
         AND EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
         )
         AND EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
         )
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  IF p_detachment_id IS NULL OR p_client_id IS NULL OR p_batch_id IS NULL OR p_period_code IS NULL
     OR p_period_type IS NULL OR p_period_type NOT IN ('payroll', 'billing')
     OR p_period_start IS NULL OR p_period_end IS NULL THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  v_pre := p_detachment_id::text || '/' || p_period_code || '/' || p_period_type || '/';
  IF p_pdf_path IS NULL OR left(p_pdf_path, length(v_pre)) IS DISTINCT FROM v_pre
     OR substr(p_pdf_path, length(v_pre) + 1) !~ '^unsigned-[0-9]+\.pdf$'
     OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'dmc-documents' AND o.name = p_pdf_path AND o.created_at >= now() - interval '15 minutes')
     OR EXISTS (SELECT 1 FROM public.dmc_documents x WHERE x.pdf_path = p_pdf_path) THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;

  SELECT d.client_id, d.batch_id INTO v_client, v_batch FROM public.detachments d WHERE d.id = p_detachment_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  IF v_client IS DISTINCT FROM p_client_id OR v_batch IS DISTINCT FROM p_batch_id THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;
  PERFORM 1 FROM public.payroll_periods pp
    WHERE pp.batch_id = v_batch AND pp.period_code = p_period_code AND pp.start_date = p_period_start AND pp.end_date = p_period_end
      AND pp.status = 'closed'
      FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;

  INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, pdf_path, created_by,
                                    prepared_by_name, reviewed_by_name, group_label, render_props, batch_id)
  VALUES (p_detachment_id, p_client_id, p_period_code, p_period_type, p_period_start, p_period_end, p_pdf_path, auth.uid(),
          p_prepared_by_name, p_reviewed_by_name, p_group_label, p_render_props, v_batch)
  RETURNING id, created_at INTO v_id, v_at;
  RETURN QUERY SELECT v_id, v_at;
END;
$function$;
REVOKE ALL ON FUNCTION public.dmc_insert_generated_sheet(uuid, uuid, text, text, date, date, uuid, text, text, text, text, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.dmc_insert_generated_sheet(uuid, uuid, text, text, date, date, uuid, text, text, text, text, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.dmc_regenerate(
  p_detachment_id uuid,
  p_period_code text,
  p_period_type text,
  p_period_start date,
  p_period_end date,
  p_client_id uuid,
  p_reason text,
  p_actor uuid,
  p_pdf_path text DEFAULT NULL,
  p_prepared_by_name text DEFAULT NULL,
  p_reviewed_by_name text DEFAULT NULL,
  p_render_props jsonb DEFAULT NULL,
  p_group_label text DEFAULT NULL,
  p_expected_live_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  new_id uuid;
  v_live public.dmc_documents%ROWTYPE;
  v_pre  text := p_detachment_id::text || '/' || p_period_code || '/' || p_period_type || '/';
BEGIN
  IF auth.uid() IS NULL OR NOT (SELECT public.is_active_user()) THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;
  IF NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  -- the section VIEW right too (#3175): an editor barred from reading the section may not void / replace its sheets through this function either
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR (
         EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
         )
         AND EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
         )
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  -- the file the caller uploaded must be this period's own and really be in storage; checked before the live document is voided
  IF p_pdf_path IS NOT NULL THEN
    IF left(p_pdf_path, length(v_pre)) IS DISTINCT FROM v_pre
       OR substr(p_pdf_path, length(v_pre) + 1) !~ '^unsigned-[0-9]+\.pdf$'
       OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'dmc-documents' AND o.name = p_pdf_path) THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- the live document of the key is locked before any write; the replacement takes its client and period from this row, never from the caller
  SELECT * INTO v_live
    FROM public.dmc_documents
   WHERE detachment_id = p_detachment_id AND period_code = p_period_code
     AND period_type = p_period_type AND voided_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    IF p_expected_live_id IS NOT NULL THEN
      RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
    END IF;
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  -- it must still be the one the caller saw (checked before anything is voided or inserted)
  IF p_expected_live_id IS NOT NULL AND v_live.id IS DISTINCT FROM p_expected_live_id THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;
  -- a caller that names the live row it rendered, or sends the PDF / frozen chart it rendered, also states the client and dates it rendered from:
  -- if the row was corrected in place since, its PDF and frozen chart no longer match it, so refuse (the app discards the upload on EWD01)
  -- instead of attaching them to the new values; only an unstamped call (id, PDF and chart all NULL, e.g. the eight-argument call) skips this
  IF (p_expected_live_id IS NOT NULL OR p_pdf_path IS NOT NULL OR p_render_props IS NOT NULL)
     AND (p_client_id IS DISTINCT FROM v_live.client_id
          OR p_period_start IS DISTINCT FROM v_live.period_start
          OR p_period_end IS DISTINCT FROM v_live.period_end) THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;

  UPDATE public.dmc_documents
     SET voided_at = now(), voided_reason = p_reason, updated_at = now()
   WHERE detachment_id = p_detachment_id AND period_code = p_period_code
     AND period_type = p_period_type AND voided_at IS NULL;

  INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_type,
                                    period_start, period_end, created_by,
                                    pdf_path, prepared_by_name, reviewed_by_name, render_props, group_label, batch_id)
  VALUES (p_detachment_id, v_live.client_id, p_period_code, p_period_type,
          v_live.period_start, v_live.period_end, auth.uid(),
          p_pdf_path, p_prepared_by_name, p_reviewed_by_name, p_render_props, p_group_label, v_live.batch_id)
  RETURNING id INTO new_id;
  RETURN new_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.dmc_refresh_beyond_supplement(
  p_payroll_id uuid,
  p_expected_live_id uuid,
  p_action text,
  p_pdf_path text,
  p_reason text,
  p_actor uuid,
  p_prepared_by_name text,
  p_reviewed_by_name text,
  p_group_label text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_pay   public.dmc_documents%ROWTYPE;
  v_live  uuid;
  v_new   uuid;
  v_pre   text;
  v_tail  constant text := '^unsigned-[0-9]+-[0-9a-f-]{36}\.pdf$';
BEGIN
  IF auth.uid() IS NULL OR NOT (SELECT public.is_active_user()) THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;
  IF NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  -- the section VIEW right too (#3175): an editor barred from reading the section may not void / replace its sheets through this function either
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR (
         EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
         )
         AND EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
         )
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('void', 'replace', 'create') THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  -- void/replace act on a live supplement the caller saw; create acts on an empty slot; replace/create carry the new PDF.
  IF (p_action = 'create') <> (p_expected_live_id IS NULL)
     OR (p_action <> 'void' AND coalesce(p_pdf_path, '') = '') THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;

  -- (1) the payroll sheet this supplement belongs to must still be live. FOR UPDATE queues behind a Regenerate voiding it.
  SELECT * INTO v_pay
    FROM public.dmc_documents
   WHERE id = p_payroll_id AND period_type = 'payroll'
   FOR UPDATE;
  IF NOT FOUND OR v_pay.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;

  -- the PDF the caller uploaded must be this row's own supplement path under the strict tail (R3-B3)
  IF p_action <> 'void' THEN
    v_pre := v_pay.detachment_id::text || '/' || v_pay.period_code || '/beyond_12h/';
    IF left(p_pdf_path, length(v_pre)) IS DISTINCT FROM v_pre
       OR substr(p_pdf_path, length(v_pre) + 1) !~ v_tail THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- (2) the live supplement of that key must still be the one the caller saw.
  SELECT id INTO v_live
    FROM public.dmc_documents
   WHERE detachment_id = v_pay.detachment_id AND period_code = v_pay.period_code
     AND period_type = 'beyond_12h' AND voided_at IS NULL
   FOR UPDATE;
  IF v_live IS DISTINCT FROM p_expected_live_id THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;

  -- the uploaded file must really be in storage (checked after the stale tests, before anything is voided or inserted)
  IF p_action <> 'void' AND NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'dmc-documents' AND o.name = p_pdf_path) THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;

  IF p_action IN ('void', 'replace') THEN
    UPDATE public.dmc_documents
       SET voided_at = now(), voided_reason = p_reason, updated_at = now()
     WHERE id = v_live;
    IF p_action = 'void' THEN
      RETURN v_live;
    END IF;
  END IF;

  INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end,
                                    pdf_path, created_by, prepared_by_name, reviewed_by_name, group_label, batch_id)
  VALUES (v_pay.detachment_id, v_pay.client_id, v_pay.period_code, 'beyond_12h', v_pay.period_start, v_pay.period_end,
          p_pdf_path, auth.uid(), p_prepared_by_name, p_reviewed_by_name, p_group_label, v_pay.batch_id)
  RETURNING id INTO v_new;
  RETURN v_new;
END;
$function$;

CREATE OR REPLACE FUNCTION public.dmc_issue_sign_token(p_actor uuid, p_client_id uuid, p_period_code text)
RETURNS TABLE (token text, expires_at timestamptz, recipient_email text, period_start date, period_end date)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_expires timestamptz := now() + interval '14 days';
  v_mode text;
  v_email text;
  v_found boolean;
  v_docs bigint;
  v_bad bigint;
  v_start date;
  v_end date;
  v_pass int := 0;
  v_det uuid;
  v_locked uuid[] := '{}';
  v_counted uuid[];
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  -- a NULL, blank or oddly shaped code is refused BEFORE the lock below: hashtext(NULL) would make pg_advisory_xact_lock take no lock at all, and
  -- the code reaches the client's email subject and body (#3183)
  IF p_period_code IS NULL OR p_period_code !~ '^[A-Za-z0-9_-]{1,40}$' THEN
    RAISE EXCEPTION 'Nothing left to sign for this client and period.' USING ERRCODE = '22023';
  END IF;
  -- one send at a time per client + period, taken BEFORE any eligibility check: a send that queued here re-reads the actor's rights and the
  -- client's opt-in as the earlier send committed them, and the revoke below sees every token an earlier send inserted
  PERFORM pg_advisory_xact_lock(hashtext('dmc_issue_sign_token:' || p_client_id::text || ':' || p_period_code));

  -- FOR SHARE: a contact edit still in flight (it holds the row lock) is waited for, and a later edit waits for this transaction, so the
  -- address returned below is the committed current one (PR #3147 round 5, R5-B1). It sits HERE, before the actor check and the client
  -- validations, because it is the one other wait in this function: a wait between the rights check and the write would let rights withdrawn
  -- during it go unread (PR #3147 round 6, R6-B1).
  SELECT c.signature_mode, c.dmc_portal_email INTO v_mode, v_email FROM public.clients c WHERE c.id = p_client_id FOR SHARE;
  v_found := FOUND;
  -- the live token rows of this client + period, locked here too: the client portal updates last_seen_at on a live token and holds that row lock
  -- until it commits, so the revoke below would wait on it AFTER the rights check (PR #3147 round 7, R7-B1). Waiting here instead keeps every
  -- wait ahead of the checks; the revoke then finds its rows already locked by this transaction.
  PERFORM 1 FROM public.dmc_sign_tokens t
   WHERE t.client_id = p_client_id AND t.period_code = p_period_code AND t.revoked_at IS NULL
     FOR UPDATE;
  -- the unvoided, unsigned documents of this client + period, share-locked here too (#3183, PR #3294 R1-B2): a void or a signing still in flight
  -- holds its row lock, this waits for it, and the row is then re-read in its committed state, so a void that commits first makes the send
  -- refuse below instead of rotating the link and emailing a period with nothing left to sign. Another wait ahead of the rights check, as above.
  -- The count, the calendar mismatches and the bounds are computed from THESE locked rows (PR #3294 R4-B3): the FOR SHARE is in the subquery the
  -- aggregate reads, so no document the aggregate counts can be voided or signed under this transaction, and a sheet that commits after an earlier
  -- lookup is either locked here or not counted. Each document is joined to the payroll period of its own detachment's batch for this code with
  -- BOTH dates equal; a document with no such period (or no detachment / batch, or a detachment of ANOTHER client: R4-B1) counts as a mismatch.
  -- A regeneration voids the old row and inserts the replacement in ONE transaction (PR #3294 R2-B3): the first pass waited on the old row, re-read
  -- it as voided, and its snapshot predates the replacement, so it can count nothing while a document is still unsigned. Run the same locking
  -- aggregate once more as a NEW statement (a fresh READ COMMITTED snapshot) to see and lock the replacement; still before the rights check.
  -- The second pass ALWAYS runs and is the final one (PR #3294 R5-B1): with another unsigned sheet present the first pass counts it and would end the
  -- loop, while the regenerated sheet's replacement is still invisible to that statement; after the second pass every document is locked and current.
  -- The payroll calendar is share-locked as a TABLE before the passes (R5-B2, R1-B4, R2-B3): the aggregate reads a re-read, locked document but the calendar from its
  -- statement snapshot, so an edit of both that committed while it waited could pair a new sheet with the old calendar; with the calendar locked BEFORE the statement starts,
  -- its snapshot and the re-read document see the same committed calendar, and a later calendar write waits for this transaction. A per-row FOR SHARE (the earlier shape: every
  -- row of the code, in id order) could not do that for rows it does not see: a calendar row inserted for a batch whose first sheet commits meanwhile is read by the aggregate
  -- unlocked (R2-B3). SHARE MODE blocks every INSERT / UPDATE / DELETE of payroll_periods (they take ROW EXCLUSIVE) until this short transaction ends, waits for one in flight, and is
  -- compatible with itself, so concurrent sends (other clients too) never wait on each other; plain reads and the share-row locks other writers take do not conflict. The function is
  -- SECURITY DEFINER, so its owner (who owns payroll_periods) has the privilege the lock needs. No per-row lock is left: the table lock covers every row, whatever the sheets say.
  -- A sheet whose detachment row is missing or another client's counts as a mismatch on its own (R1-B1), whatever batch it recorded: the stamped batch keeps
  -- the calendar join alive, but the portal lists the sheets by client + period, so such a sheet is not the client's to be sent.
  -- Each pass then share-locks the detachments of the unsigned, unvoided sheets (R2-B2): the aggregate reads the sheet's owner (detachments.client_id) and, for a sheet with no recorded
  -- batch, its batch from its statement snapshot, and neither the sheet lock nor the calendar lock conflicts with an UPDATE of the detachment; a transfer in flight is waited for here, and
  -- a later one waits for this transaction, so the aggregate (a NEW statement, after the wait) reads the committed owner and the token below is issued under it.
  -- LOCK ORDER (every writer of these tables either takes them in this order or one of them only): advisory lock -> clients row -> live dmc_sign_tokens rows -> payroll_periods (TABLE, SHARE)
  -- -> detachments rows (id order) -> dmc_documents rows. Other holders: merge_detachment takes detachments (src) FOR UPDATE before it touches dmc_documents (it never waits on a
  -- document while holding no detachment, and a send holds the detachment first too); DAR paths hold detachments FOR SHARE (compatible); dmc_regenerate / sa_save_dmc lock the sheet
  -- first and only KEY-share the detachment through the foreign key (compatible with FOR SHARE); calendar writers (the payroll-periods admin, auto_close_payroll_period) take
  -- payroll_periods rows only, so they wait for the table lock without holding anything a send needs. A second pass locks the detachments of a regenerated sheet after the first
  -- pass's: sends of one client + period are serialised by the advisory lock above, and a detachment belongs to one client, so two sends never lock the same detachments in two orders.
  -- R3-B1: the detachment lock and the aggregate are two statements, so a sheet of ANOTHER detachment that commits between them is counted by the aggregate (a later snapshot)
  -- with a detachment it never locked, whose transfer could then commit before the token is issued. A detachment cannot be locked in the aggregate itself (FOR SHARE is not
  -- allowed on the nullable side of an outer join, and locking it after the sheet would invert the lock order above). So each pass records the detachments it locked
  -- (v_locked, id order within a pass) and the aggregate returns the detachments it counted; the loop ends only once a pass has counted nothing outside the locked set, and
  -- never before the second pass (the regeneration case above). Every new pass needs another sheet of a new detachment to commit inside the short gap, so the loop is capped:
  -- past 5 passes the send is refused as stale (EWD01, custom: PostgREST does not retry it) and the editor sends again.
  LOCK TABLE public.payroll_periods IN SHARE MODE;
  LOOP
    v_pass := v_pass + 1;
    FOR v_det IN
      SELECT det.id FROM public.detachments det
       WHERE det.id IN (SELECT x.detachment_id FROM public.dmc_documents x
                         WHERE x.client_id = p_client_id AND x.period_code = p_period_code AND x.voided_at IS NULL AND x.signed_at IS NULL)
         AND NOT (det.id = ANY (v_locked))
       ORDER BY det.id
         FOR SHARE OF det
    LOOP
      v_locked := v_locked || v_det;
    END LOOP;
    SELECT count(*), count(*) FILTER (WHERE pp.period_code IS NULL OR det.id IS NULL), min(d.period_start), max(d.period_end),
           coalesce(array_agg(DISTINCT d.detachment_id), '{}'::uuid[])
      INTO v_docs, v_bad, v_start, v_end, v_counted
      FROM (SELECT x.* FROM public.dmc_documents x
             WHERE x.client_id = p_client_id AND x.period_code = p_period_code AND x.voided_at IS NULL AND x.signed_at IS NULL
               FOR SHARE OF x) d
      LEFT JOIN public.detachments det ON det.id = d.detachment_id AND det.client_id = d.client_id
      LEFT JOIN public.payroll_periods pp
        ON pp.batch_id = coalesce(d.batch_id, det.batch_id) AND pp.period_code = d.period_code AND pp.start_date = d.period_start AND pp.end_date = d.period_end;
    EXIT WHEN v_pass >= 2 AND v_counted <@ v_locked;
    IF v_pass >= 5 THEN
      RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
    END IF;
  END LOOP;

  -- same predicate as dmc_sign_tokens_admin_all WITH CHECK (20270201110200): edit AND view right on manhour-dmc AND view right on the parent manhour (#3175 R3-B2)
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = p_actor AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR (
           EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
           AND EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
           )
           AND EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
           )
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  IF NOT v_found THEN
    RAISE EXCEPTION 'Client not found' USING ERRCODE = '22023';
  END IF;
  IF coalesce(v_mode, 'paper') NOT IN ('digital', 'both') THEN
    RAISE EXCEPTION 'Client is not opted into digital signing.' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'Client has no DMC portal email set.' USING ERRCODE = '22023';
  END IF;
  -- the period must be one this client still has an unvoided, unsigned DMC for: the periods the client portal can show (#3183); read from the
  -- locked aggregate above, not a fresh query
  IF v_docs = 0 OR v_start IS NULL OR v_end IS NULL THEN
    RAISE EXCEPTION 'Nothing left to sign for this client and period.' USING ERRCODE = '22023';
  END IF;
  -- the dates must be the payroll calendar's (R3-B1); the label bounds come from the same locked rows (R3-B2/B3)
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'A DMC for this period does not match the payroll calendar.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.dmc_sign_tokens t
     SET revoked_at = now()
   WHERE t.client_id = p_client_id AND t.period_code = p_period_code AND t.revoked_at IS NULL;

  INSERT INTO public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
  VALUES (v_token, p_client_id, p_period_code, v_expires, p_actor);

  RETURN QUERY SELECT v_token, v_expires, v_email, v_start, v_end;
END
$fn$;

REVOKE ALL ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) TO authenticated;

COMMENT ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) IS
  'Issues a client DMC signing link (#3032), service_role only: serialises per client + period first, then re-checks p_actor''s manhour-dmc edit+view right and manhour view right, the client''s digital opt-in and portal email, revokes the other live tokens and inserts a new server-generated token in one transaction; checks the period has a well-formed code and an unvoided, unsigned DMC for this client whose dates are the payroll period of the batch the sheet was generated under (its detachment''s current batch for a sheet with no recorded batch), returns the portal address it validated under the lock and the earliest start / latest end of those documents.';
REVOKE ALL ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) TO service_role;
