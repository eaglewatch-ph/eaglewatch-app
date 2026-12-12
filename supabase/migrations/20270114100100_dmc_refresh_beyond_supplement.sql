-- The over-12h supplement (dmc_documents.period_type 'beyond_12h') rides with its payroll DMC. Generate and Regenerate both rebuild it
-- (lib/dmc/supplement.ts) AFTER rendering and uploading its PDF, which takes seconds. In that gap the other action can finish:
--   * dmc_regenerate voids WHATEVER supplement is live by key, so a replace could void the corrected supplement a concurrent Regenerate
--     had just made (R2-B1), and
--   * a create inserted a stale supplement even though its own payroll sheet had been voided meanwhile (R2-B2).
-- One function does the void / replace / create in ONE transaction and re-checks both facts under row locks:
--   1. the payroll row the caller built the supplement for is still live (else 'stale'), and
--   2. the live supplement is still the one the caller saw (p_expected_live_id; null = none) (else 'stale').
-- 'stale' is SQLSTATE EWD01 (the code sa_save_dmc uses): a custom code, so PostgREST does not retry it. Nothing is written on a stale call.
-- The caller uploads the PDF first and passes its path, so the new row is complete on insert (no separate stamp UPDATE).
--
-- WHO MAY CALL: an active account in the admin tier (the admin-tier lint requires the helper, not the 'admin' literal) that may also EDIT the
-- 'manhour-dmc' admin section: the server actions apply requireAdminSectionEdit('manhour-dmc'), but this function is executable by
-- authenticated, so the database refuses a view-only admin that calls it directly (R3-B1). The section check mirrors canEditSection
-- (lib/admin-rbac/access.ts), inlined exactly like beyond12__can_edit_section (20261205100100_beyond_12_supervisor_rpcs.sql) but for
-- 'manhour-dmc': an active super admin / department manager always; any other admin needs one classification with no 'all' or 'write'
-- restriction on the section, so an unclassified admin cannot write. auth.uid() null (service role, anon) is refused.
-- dmc_regenerate is left as it is: payroll/billing still use it (hardening the table policy and that RPC is a separate change).
-- CREATED_BY IS auth.uid(): p_actor is accepted for call-compatibility and ignored, so a caller cannot attribute a row to someone else (R3-B2).
-- THE PDF PATH must sit under '<detachment_id>/<period_code>/beyond_12h/' of the anchored payroll row, with the same strict file-name tail
-- sa_save_dmc enforces (20261231100100_sa_dmc_print.sql), else 22023 'invalid input' (R3-B3). void carries no PDF and skips the check.
-- THE PDF MUST EXIST: a replace/create whose path has no object in the 'dmc-documents' bucket is refused (22023) BEFORE the live supplement is
-- voided, so a never-uploaded file cannot leave the key with a supplement nobody can download (R4-B1).
-- Grants: PUBLIC and anon revoked, authenticated granted (the app calls it on the user-session client); service_role gets none, since the
-- gate would refuse it anyway.
-- Written as CREATE OR REPLACE with its REVOKE/GRANT restated; replays from zero and on prod.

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
                                    pdf_path, created_by, prepared_by_name, reviewed_by_name, group_label)
  VALUES (v_pay.detachment_id, v_pay.client_id, v_pay.period_code, 'beyond_12h', v_pay.period_start, v_pay.period_end,
          p_pdf_path, auth.uid(), p_prepared_by_name, p_reviewed_by_name, p_group_label)
  RETURNING id INTO v_new;
  RETURN v_new;
END;
$function$;

REVOKE ALL ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) TO authenticated;
