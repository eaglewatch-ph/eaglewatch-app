-- supabase/migrations/20270116101700_dmc_regenerate_owner_scope.sql
--
-- WHY: dmc_regenerate (20270115100200_dmc_regenerate_atomic_stamp.sql) is SECURITY DEFINER and executable by authenticated, so the database,
-- not only the server action (regenerateDmc), has to refuse what the action refuses. Three gaps:
--   #2860: the gate was the profiles 'admin' role literal, so an admin who is VIEW-ONLY on the 'manhour-dmc' section (the server action applies
--          requireAdminSectionEdit) could call the RPC directly and void + replace a payroll / billing DMC.
--   #2861: the replacement row took client_id / period_start / period_end from the caller's arguments, so a direct call could attach the
--          document to another client or period than the one it replaces.
--   #2862: created_by was the caller-supplied p_actor, so a caller could attribute the row to someone else.
--
-- WHAT: the same fourteen-argument function, re-created with CREATE OR REPLACE (the signature does not change, so no DROP, no overload and the
-- grants stay; they are restated below).
--   * WHO MAY CALL: an active account in the admin tier (is_admin_tier(), not the 'admin' literal) that may also EDIT the 'manhour-dmc' admin
--     section, copied exactly from dmc_refresh_beyond_supplement (20270114100100): an active super admin / department manager always; any other
--     admin needs one classification with no 'all' or 'write' restriction on the section. The admin-tier test is repeated on that same profile
--     row (has_admin_tier_role(p.roles)), so one profile version has to satisfy both the tier and the section check. auth.uid() null (service role, anon) is refused with
--     42501 'account is not active' (the old body refused it through the profiles check; the old `auth.uid() IS NOT NULL AND` escape is gone).
--     Not active -> 42501 'account is not active'; not admin tier or view-only -> 42501 'not authorized' (was P0001 'not authorized').
--   * THE LIVE ROW IS THE SOURCE: the live row of the key (detachment_id, period_code, period_type, voided_at IS NULL) is ALWAYS locked FOR UPDATE
--     into a row variable before any write. p_expected_live_id not null and different from that row's id (or no live row) -> EWD01 'stale', as
--     before; p_expected_live_id NULL and no live row -> 22023 'invalid input' (nothing to regenerate). The INSERT takes client_id,
--     period_start and period_end FROM THE LOCKED LIVE ROW. p_client_id, p_period_start and p_period_end stay in the signature for call
--     compatibility (the deployed and the new app both pass them). When the call is stamped (p_expected_live_id, p_pdf_path or
--     p_render_props not null) they must equal the locked row's client_id, period_start and period_end (IS DISTINCT FROM on each), else
--     EWD01 'stale' before any write: the row was corrected in place after the caller rendered its chart. Only an unstamped call (all three
--     NULL, e.g. the eight-argument call) IGNORES them. No live row with p_expected_live_id set is also EWD01.
--   * created_by IS auth.uid(): p_actor is accepted for call compatibility and ignored (same as dmc_refresh_beyond_supplement).
--   Kept unchanged: the pdf path prefix + 'unsigned-<epoch ms>.pdf' tail + storage.objects existence check (before anything is voided), the
--   void-by-key UPDATE, and the stamp columns written in the same INSERT.
--
-- GRANTS (unchanged): PUBLIC and anon revoked; authenticated and service_role granted. service_role keeps the grant but the body refuses it
-- (auth.uid() is null).
--
-- ORDER: safe to apply before or after the app: the signature and the arguments the app passes are unchanged (no app change). A caller the app
-- already refuses (view-only admin) is now refused by the database too.
--
-- ROLLBACK: re-run the function body of 20270115100200_dmc_regenerate_atomic_stamp.sql (CREATE OR REPLACE; grants unchanged).

set local lock_timeout = '5s';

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
                                    pdf_path, prepared_by_name, reviewed_by_name, render_props, group_label)
  VALUES (p_detachment_id, v_live.client_id, p_period_code, p_period_type,
          v_live.period_start, v_live.period_end, auth.uid(),
          p_pdf_path, p_prepared_by_name, p_reviewed_by_name, p_render_props, p_group_label)
  RETURNING id INTO new_id;
  RETURN new_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) TO authenticated, service_role;
