-- supabase/migrations/20270115100200_dmc_regenerate_atomic_stamp.sql
--
-- WHY: Regenerate of a payroll / billing DMC (app/dashboard/admin/manhour/dmc/actions.ts regenerateDmc) uploads the new PDF, then calls
-- dmc_regenerate, which voids the live document and inserts its replacement with pdf_path NULL, and COMMITS. Only then did the app run a
-- second statement: UPDATE the new row with pdf_path, prepared_by_name, reviewed_by_name, render_props and group_label. If that UPDATE
-- failed (RLS, a dropped connection, a timeout), the old document was already void and the only live one had no PDF and no frozen chart:
-- nobody could print, sign or bundle the period (issue #2792; its supplement half is closed by 20270114100100_dmc_refresh_beyond_supplement.sql).
--
-- WHAT: dmc_regenerate takes the stamp as five trailing parameters (plus p_expected_live_id, below), all DEFAULT NULL, and writes them in the SAME INSERT that follows the
-- void, so void + insert + stamp is one transaction: either the replacement exists complete or nothing changed.
--   p_pdf_path text, p_prepared_by_name text, p_reviewed_by_name text, p_render_props jsonb, p_group_label text
-- Column types are those of public.dmc_documents (pdf_path/prepared_by_name/reviewed_by_name/group_label text, render_props jsonb).
-- The defaults keep the DEPLOYED app working through the deploy gap: it still calls with the eight named arguments and runs its own UPDATE
-- afterwards; the new row then simply has pdf_path NULL until that UPDATE, exactly as before.
-- A non-null p_pdf_path must sit under '<detachment_id>/<period_code>/<period_type>/' with the app's file name 'unsigned-<epoch ms>.pdf'
-- (the path regenerateDmc builds) and must exist in the 'dmc-documents' bucket, else 22023 'invalid input' BEFORE anything is voided, so a
-- never-uploaded or foreign file cannot become the live document's PDF. The same pattern as dmc_refresh_beyond_supplement.
-- Everything else is carried over unchanged from the latest definition (20260604140001_rls_p0_is_active_user_and_rpc_guards.sql): the
-- active-account check, the profiles 'admin' role check, SECURITY DEFINER, SET search_path to 'public', the void-by-key UPDATE and the
-- p_actor created_by. (Moving the role check to the admin tier, or created_by to auth.uid(), is a separate change.)
--
-- R1-B1 (stale Regenerate): a sixth trailing parameter, p_expected_live_id uuid DEFAULT NULL, is the live document id the caller read before it
-- rendered. When not null, the live row of the key is locked (FOR UPDATE) and, if it is no longer that id (a newer Regenerate or a corrected
-- DMC replaced it meanwhile), the call raises EWD01 'stale' BEFORE anything is voided or inserted, so a delayed Regenerate cannot void a
-- newer corrected DMC. NULL keeps the old behaviour (the deployed app does not pass it). Same pattern as dmc_refresh_beyond_supplement.
--
-- GRANTS (unchanged from 20260601140000 + 20260907090000): PUBLIC and anon revoked; authenticated and service_role granted. service_role
-- gets the grant but the body refuses it (auth.uid() is null, so the profiles check fails): see 20260907120000.
--
-- ORDER: a changed argument list is a new function. The old eight-argument function is dropped in this file (an overload with defaults would
-- make the eight-named-argument call ambiguous) and the new one created in the same transaction. Apply this file BEFORE the app code
-- that passes the new arguments is deployed (a new app against the old function would fail on the unknown argument names). The old app
-- keeps working against the new function.
--
-- ROLLBACK: drop the fourteen-argument function and re-create the eight-argument one from 20260604140001 with its grants (the new app code
-- must be rolled back first, since it passes the new argument names).
--
-- admin-tier-ok: dmc_regenerate — the 'admin' literal role check is carried over unchanged from 20260604140001 (this change only makes the stamp atomic); moving it to the admin tier is its own change.

set local lock_timeout = '5s';

DO $drop$
BEGIN
  DROP FUNCTION IF EXISTS public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid);
END
$drop$;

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
  v_live uuid;
  v_pre  text := p_detachment_id::text || '/' || p_period_code || '/' || p_period_type || '/';
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_active_user() THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  -- the file the caller uploaded must be this period's own and really be in storage; checked before the live document is voided
  IF p_pdf_path IS NOT NULL THEN
    IF left(p_pdf_path, length(v_pre)) IS DISTINCT FROM v_pre
       OR substr(p_pdf_path, length(v_pre) + 1) !~ '^unsigned-[0-9]+\.pdf$'
       OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'dmc-documents' AND o.name = p_pdf_path) THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- the live document of the key must still be the one the caller saw (checked before anything is voided or inserted)
  IF p_expected_live_id IS NOT NULL THEN
    SELECT id INTO v_live
      FROM dmc_documents
     WHERE detachment_id = p_detachment_id AND period_code = p_period_code
       AND period_type = p_period_type AND voided_at IS NULL
     FOR UPDATE;
    IF v_live IS DISTINCT FROM p_expected_live_id THEN
      RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
    END IF;
  END IF;

  UPDATE dmc_documents
     SET voided_at = now(), voided_reason = p_reason, updated_at = now()
   WHERE detachment_id = p_detachment_id AND period_code = p_period_code
     AND period_type = p_period_type AND voided_at IS NULL;

  INSERT INTO dmc_documents (detachment_id, client_id, period_code, period_type,
                             period_start, period_end, created_by,
                             pdf_path, prepared_by_name, reviewed_by_name, render_props, group_label)
  VALUES (p_detachment_id, p_client_id, p_period_code, p_period_type,
          p_period_start, p_period_end, p_actor,
          p_pdf_path, p_prepared_by_name, p_reviewed_by_name, p_render_props, p_group_label)
  RETURNING id INTO new_id;
  RETURN new_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) TO authenticated, service_role;
