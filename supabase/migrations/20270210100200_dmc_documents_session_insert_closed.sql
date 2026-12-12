-- pipeline: apply-after-deploy
-- supabase/migrations/20270210100200_dmc_documents_session_insert_closed.sql
--
-- WHY (#3314, the redesign after review round 3): 20270210100100 gives the admin Generate action a one-step save (dmc_insert_generated_sheet: it locks the store and checks the
-- batch and calendar the dates came from). Its trigger still lets a signed-in session insert a sheet, stamped from the store's current batch, ONLY so that the app deployed
-- before that PR keeps working between the apply and the deploy. That path guesses the batch (it cannot tell batch A from a batch B with identical dates, R3-B3), so once the
-- new app is live no session may insert a sheet: every writer of dmc_documents is then a definer function (dmc_insert_generated_sheet, sa_save_dmc, dmc_regenerate,
-- dmc_refresh_beyond_supplement) or the service role.
--
-- WHAT: dmc_documents_stamp_batch() restated from 20270210100100 with the session INSERT branch replaced by a refusal (42501). The UPDATE branch and the non-session stamping are
-- unchanged; the trigger binding, SECURITY INVOKER, search_path and the REVOKE are as before.
--
-- ORDER: -- pipeline: apply-after-deploy. Applied once the production deploy of the merge commit (which saves through dmc_insert_generated_sheet) has succeeded. An old instance
-- still serving during the rollout gets 42501 on Generate; the PDF it uploaded is left unreferenced (the editor generates again on the new instance).
-- ROLLBACK: re-run the dmc_documents_stamp_batch() body of 20270210100100.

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
  -- INSERT: a session never writes a sheet directly; Generate saves through dmc_insert_generated_sheet
  IF v_session THEN
    RAISE EXCEPTION 'A DMC sheet is saved through Generate.' USING ERRCODE = '42501';
  END IF;
  IF NEW.batch_id IS NULL THEN
    SELECT d.batch_id INTO NEW.batch_id FROM public.detachments d WHERE d.id = NEW.detachment_id AND d.client_id = NEW.client_id;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.dmc_documents_stamp_batch() FROM PUBLIC, anon, authenticated, service_role;
