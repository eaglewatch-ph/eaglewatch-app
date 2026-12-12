-- supabase/migrations/20270213100000_dmc_upload_discard_claim.sql
--
-- WHY (#53): generateDmc / regenerateDmc upload the sheet PDF (unsigned-<ms>.pdf) BEFORE the save RPC. When the RPC is refused the app drops the upload, but first it read
-- dmc_documents for a row that references the path and removed the file only when none did. Between that read and the storage delete, another authorised save of the SAME path
-- (an authenticated DMC editor calling dmc_insert_generated_sheet / dmc_regenerate directly through PostgREST) could commit a row pointing at it: the cleanup then deleted a PDF a
-- live sheet points at. Nothing reserved the path.
--
-- WHAT: a database-side claim every writer honours.
--   * public.dmc_discarded_uploads: the paths the app has claimed for discard (a tombstone). Service-only, see the grant note at the table.
--   * public.dmc_claim_upload_discard(p_path): under a per-path advisory lock (pg_advisory_xact_lock(hashtextextended('dmc-upload:' || path, 0))) it returns false when a
--     dmc_documents row already references the path (the upload must stay), else records the tombstone and returns true (the app may delete the file). service_role only.
--   * dmc_insert_generated_sheet, dmc_regenerate and dmc_refresh_beyond_supplement take the SAME advisory lock when given a path and refuse 22023 'invalid input' when the
--     path is tombstoned. Either the writer commits first (the claim then sees its row and returns false) or the claim commits first (the writer then refuses): the two can no
--     longer both succeed.
--   * a BEFORE UPDATE guard (dmc_documents_guard_pdf_path, R1-B1 / R2-B1) refuses a SESSION (authenticated / anon) change of dmc_documents.pdf_path: the table grant and the editor policy let a
--     raw PATCH point a live sheet at a claimed path, past the lock and the tombstone. The app never does that (pdf_path only travels as an RPC argument). Any other role
--     (service_role, an owner running a repair) may change it, but to a non-null path only under the same per-path advisory lock, read committed, and never to a tombstoned path
--     (22023): a service-role UPDATE cannot point a live sheet at a file the claim then deletes. The definer writers only INSERT, so the trigger never fires for them.
--   * the claim and the writers' path branches refuse any isolation level but READ COMMITTED (R1-B2, the sp_inspection / storage_retirements pattern): an advisory lock orders
--     two transactions but does not refresh a REPEATABLE READ snapshot, so the read after the lock could miss the other side's commit. The 'void' action carries no path and is not gated.
--
-- LOCK ORDER: the claim takes only the advisory lock and then plain reads / one insert into its own table, so it holds no row lock any writer waits for. Each writer takes ONE
-- advisory lock (its own path) and takes it before every table or row lock it already took (detachments / payroll_periods FOR SHARE, the live dmc_documents FOR UPDATE), the
-- earlier steps being plain reads of profiles and storage.objects. So no cycle exists: nobody holds a row lock while waiting for an advisory lock, and the advisory lock is held to the end
-- of the writer's transaction, so the claim's read after its own lock sees the writer's committed row.
--
-- The three writers are restated from their latest bodies (20270210100100, nothing later replaces them) unchanged except for the lock + tombstone check; every SET, SECURITY mode, signature
-- and the REVOKE / GRANT lines are carried over (a replacement keeps its grants: CREATE OR REPLACE with the same signature).
--
-- OUT OF SCOPE: lib/dmc/signed-scan-attach.ts. Its paths carry a random UUID (no other caller can name the same path) and its RPC is service-role only, so the race above cannot occur there.
-- A tombstone row is a few bytes per refused save and stays: a discarded path is never reused (the app names uploads by timestamp).

CREATE TABLE IF NOT EXISTS public.dmc_discarded_uploads (
  path         text PRIMARY KEY,
  discarded_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.dmc_discarded_uploads ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: dmc_discarded_uploads — intentionally unreachable by sessions (RLS on, no policy, no anon / authenticated grant): read and written only by the SECURITY DEFINER functions below (definer-owned) and by service_role.
REVOKE ALL ON public.dmc_discarded_uploads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dmc_discarded_uploads TO service_role;

-- R1-B1: a session never changes the PDF of a sheet (same shape as dmc_documents_guard_signed_columns: INVOKER, current_user is the session role).
-- R2-B1: any other role that sets pdf_path to a non-null value takes the writers' per-path lock, requires read committed and refuses a tombstoned path, so the claim and the
-- UPDATE cannot both succeed. INVOKER is enough: the roles that reach that branch (service_role holds SELECT on the tombstones; postgres / supabase_admin are superusers) can read the table.
CREATE OR REPLACE FUNCTION public.dmc_documents_guard_pdf_path()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $g$
BEGIN
  IF NEW.pdf_path IS NOT DISTINCT FROM OLD.pdf_path THEN
    RETURN NEW;
  END IF;
  IF current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'The PDF of a DMC sheet is set when it is generated.' USING ERRCODE = '42501';
  END IF;
  IF NEW.pdf_path IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || NEW.pdf_path, 0));
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'dmc_upload_isolation: This DMC upload cannot be saved or discarded in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.dmc_discarded_uploads u WHERE u.path = NEW.pdf_path) THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$g$;
REVOKE ALL ON FUNCTION public.dmc_documents_guard_pdf_path() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dmc_documents_guard_pdf_path() TO service_role;
DO $drop_trg$ BEGIN DROP TRIGGER IF EXISTS dmc_documents_guard_pdf_path ON public.dmc_documents; END $drop_trg$;
CREATE TRIGGER dmc_documents_guard_pdf_path
  BEFORE UPDATE OF pdf_path ON public.dmc_documents
  FOR EACH ROW EXECUTE FUNCTION public.dmc_documents_guard_pdf_path();

CREATE OR REPLACE FUNCTION public.dmc_claim_upload_discard(p_path text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_path IS NULL OR p_path = '' THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || p_path, 0));
  -- the advisory lock orders the two sides but does not refresh a REPEATABLE READ / SERIALIZABLE snapshot, so the read below could miss a row the other side has just
  -- committed. App / PostgREST calls are read committed; any other isolation level is refused.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001',
      MESSAGE = 'dmc_upload_isolation: This DMC upload cannot be saved or discarded in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.';
  END IF;
  -- a sheet row (voided or not) that references the path keeps the upload; each statement here reads a fresh snapshot, so a writer that held the lock first is seen
  IF EXISTS (SELECT 1 FROM public.dmc_documents d WHERE d.pdf_path = p_path) THEN
    RETURN false;
  END IF;
  INSERT INTO public.dmc_discarded_uploads (path) VALUES (p_path) ON CONFLICT (path) DO NOTHING;
  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.dmc_claim_upload_discard(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dmc_claim_upload_discard(text) TO service_role;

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
  -- the claim of dmc_claim_upload_discard: serialised with it on this path BEFORE any table lock below, and refused when the app already discarded the file
  IF p_pdf_path IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || p_pdf_path, 0));
    -- the advisory lock orders the two sides but does not refresh a REPEATABLE READ / SERIALIZABLE snapshot, so the read below could miss a row the other side has just
    -- committed. App / PostgREST calls are read committed; any other isolation level is refused.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'dmc_upload_isolation: This DMC upload cannot be saved or discarded in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.dmc_discarded_uploads u WHERE u.path = p_pdf_path) THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
  END IF;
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

  -- the claim of dmc_claim_upload_discard: serialised with it on this path BEFORE any table lock below, and refused when the app already discarded the file
  IF p_pdf_path IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || p_pdf_path, 0));
    -- the advisory lock orders the two sides but does not refresh a REPEATABLE READ / SERIALIZABLE snapshot, so the read below could miss a row the other side has just
    -- committed. App / PostgREST calls are read committed; any other isolation level is refused.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'dmc_upload_isolation: This DMC upload cannot be saved or discarded in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.dmc_discarded_uploads u WHERE u.path = p_pdf_path) THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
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

  -- the claim of dmc_claim_upload_discard: serialised with it on this path BEFORE any table lock below, and refused when the app already discarded the file
  IF p_action <> 'void' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('dmc-upload:' || p_pdf_path, 0));
    -- the advisory lock orders the two sides but does not refresh a REPEATABLE READ / SERIALIZABLE snapshot, so the read below could miss a row the other side has just
    -- committed. App / PostgREST calls are read committed; any other isolation level is refused.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'dmc_upload_isolation: This DMC upload cannot be saved or discarded in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.dmc_discarded_uploads u WHERE u.path = p_pdf_path) THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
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

REVOKE ALL ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) TO authenticated;
