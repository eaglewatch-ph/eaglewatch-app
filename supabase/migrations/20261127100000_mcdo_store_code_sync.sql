-- 20261127100000_mcdo_store_code_sync.sql
-- McDonald's Stores: the DATABASE keeps detachments.store_code in step with the store linked to the detachment (#2012, #2045, #2046, #2047).
--
-- detachments.store_code is a COPY of mcdo_stores.store_code for the store linked to that detachment (mcdo_stores.detachment_id, 1:1 through
-- the partial unique index mcdo_stores_detachment_id_uq). Reconcile's bulk confirm treats a detachment whose copy is set as "already linked",
-- so a stale or missing copy hides a detachment from the queue or shows a wrong link. mcdo_link_store (20261125100000) and mcdo_unlink_store
-- (20261124100000) already write link, copy and recon row in one transaction. Four other paths still did it in separate steps:
--   * Stores-page save: read the prior detachment, unlink, null its copy UNCONDITIONALLY, revert the agency (3 writes); a link never wrote
--     the copy or cleared the recon row, and a detachment that already had a store failed with a raw unique violation (#2012).
--   * Import confirm, recode: the copy was written in its own update before the store write, plus compensating put-back code (#2045).
--   * Import Undo: step 1 bulk-nulled copies before deleting the inserted stores; step 3 checked "still linked" and then wrote the old
--     code (check-then-write) (#2012, #2045).
--   * Reconcile classify: checked "not linked" and upserted the recon row in a separate call, so a link committing in between left a
--     recon row on a linked detachment (#2046).
--
-- WHAT THIS MIGRATION DOES
--   1. A one-time repair: every LINKED detachment whose copy differs from its store's code gets the store's code.
--   2. mcdo_stores_sync_detachment_code() + 3 row triggers on mcdo_stores (AFTER UPDATE OF detachment_id, store_code; AFTER INSERT; AFTER
--      DELETE): the copy follows any link change, recode, insert or delete in the SAME statement, for every writer present and future.
--   3. detachments_derive_store_code() + 1 BEFORE UPDATE OF store_code trigger on detachments: a DIRECT write of the copy (a request of the
--      old app code still in flight after the deploy) is coerced to the derived value (spec D10).
--   4. mcdo_save_store(...): the whole Stores-page save in one transaction.
--   5. mcdo_classify_detachment(...): classify under a lock on the detachment row.
--   mcdo_link_store and mcdo_unlink_store are NOT redefined (live, md5-verified); their explicit UPDATE detachments is now redundant with
--   the trigger but harmless and idempotent.
--
-- LOCK ORDER (every writer): mcdo_stores rows (id order where one statement locks several), THEN detachments, THEN mcdo_detachment_recon.
-- A store write takes the store row lock itself and its AFTER trigger then updates the detachments row: the existing order, so a Stores
-- save, an import recode / delete, an Undo, mcdo_link_store and mcdo_unlink_store queue behind one another. Known exposure (spec D1):
-- sa_territory_apply (20261121110000) locks detachments BEFORE the linked mcdo_stores rows, the opposite order; mcdo_link_store already has
-- this exposure and the triggers extend it to the other store writers. It needs a territory apply and a write on the SAME store in the same
-- second; Postgres' deadlock detector (40P01) or lock_timeout aborts ONE side and every side rolls back whole. Multi-row Undo deletes fire
-- their triggers in scan order (also covered by that backstop). Re-ordering sa_territory_apply is a follow-up, not this migration.
--
-- THE COPY RULES
--   * a linked detachment's copy = its store's store_code (the store-side trigger writes it; the detachment-side trigger enforces it);
--   * a CLEAR (link moved away, store deleted) nulls a copy only while it still equals the code the departing store had
--     (AND store_code = OLD.store_code), as mcdo_unlink_store does;
--   * the SET branch is UNCONDITIONAL (no IS DISTINCT FROM): a link always takes the detachment's row lock, even when the copy already
--     holds the right code, so classify and legacy direct writes serialize on it (spec D11);
--   * an UNLINKED detachment keeps whatever copy it has (spec D4: detachments.store_code predates the migrations, some McDo detachments may
--     hold a pre-link code); the detachment-side trigger only refuses to INTRODUCE a code on one.
--
-- DECISIONS (spec docs/superpowers/specs/2026-11-14-mcdo-store-code-sync-design.md; D1-D18)
--   D1 territory-apply lock order accepted (above) · D2 recon of detachments triggers (below) · D3 trigger functions SECURITY DEFINER, the
--   two callable functions SECURITY INVOKER service_role-only · D4 unlinked detachments with a copy are NOT repaired · D5 Undo restoring a
--   store's code moves the copy of the detachment it is linked to NOW · D6 a Stores save always sets manually_edited / edited_by / edited_at
--   · D7 the two LOCK TABLEs below (mcdo_stores, then detachments) keep a store write AND a direct detachment write from slipping
--   between the repair snapshot and the triggers going live; the old app code keeps running until the deploy, its direct detachment writes
--   are made harmless by D10 once the triggers exist · D8 mcdo_save_store catches a unique violation of
--   mcdo_stores_detachment_id_uq ONLY and answers detachment_taken · D9 the store-side trigger's lock_timeout bounds only the detachment
--   wait inside it; a plain store UPDATE / DELETE waiting on a locked STORE row waits before the trigger runs, bounded only by the caller
--   role's statement_timeout (service_role on the local stack: see the sql-arms spec header) · D10 the copy is derived on the detachments side too
--   · D11 SET branch unconditional · D12 D10 is UPDATE-only (a new detachment cannot have a store linked yet; a coerced INSERT would break
--   seeds that insert a code) · D13 save-then-link race: mcdo_link_store fails with a raw 23505 on the unique index and rolls back whole
--   (not redefined here) · D14 classify locks the detachment FOR NO KEY UPDATE (as sa_territory_apply) so child FK KEY SHARE locks are not
--   blocked · D15 agency_changed = the link logic actually changed the agency VALUE (link sets 'Eaglewatch', unlink clears it; a store already Eaglewatch
--   moved to another detachment reports false) AND agency was not typed in p_fields (this is the reading of D15's "defaulted / reverted"); a D8 catch that finds no holder returns detachment_taken with null taken_by_* · D16 see SCOPE · D17 see MIGRATION LOCKING ·
--   D18 test fixtures that need a state the triggers prevent disable BOTH relevant triggers while seeding.
--
-- D2 RECON (BEFORE UPDATE triggers on public.detachments in the replayed schema, and what a store_code-only UPDATE meets):
--   detachments_dar_hours_guard_trg (BEFORE INSERT OR UPDATE, SECURITY DEFINER): acts only on is_dar_enabled / dar_owns_hours_from; for
--     a store_code-only change it touches nothing (its role checks apply to 'authenticated'/'anon' JWT roles only).
--   detachments_termination_guard (BEFORE INSERT OR UPDATE OF status, end_date, start_date), option_list_canon_/lock_detachments
--     (OF city, uniform_type), trg_detachments_pool_integrity (OF parent_detachment_id, client_id, area, status, end_date, is_main_office),
--     trg_detachments_guard_client_id (OF client_id), store_groups_lock_upd / dirty_upd (OF store_group, status, client_id, sa_name_raw):
--     column-restricted, never fire on a store_code-only UPDATE.
--   trg_detachments_guard_sa_columns (BEFORE UPDATE, SECURITY INVOKER): rejects only when current_user IN ('authenticated','anon'); the
--     SECURITY DEFINER trigger function below runs as its owner and service_role is not in that list, so both pass.
--   snapshot_detachment_shift (AFTER UPDATE): writes an audit row only when a duty_* column changed. Nothing blocks.
--
-- SCOPE (D16): detachments_derive_store_code applies to every client's detachments. No writer of detachments.store_code other than the McDo
-- paths exists in app/ or lib/ (checked at build time); scripts outside the repo are unverified.
--
-- MIGRATION LOCKING (D17, D7a): both `supabase db reset` (the CLI replay) and `apply_migration` apply a migration file STATEMENT BY STATEMENT, each
-- statement in its own implicit transaction. So a top-level LOCK TABLE fails there ("LOCK TABLE can only be used in transaction blocks", seen
-- in the replay of an earlier draft of this file) and a top-level SET LOCAL is a no-op; repo precedent:
-- 20261115100000_doc201_license_changes_and_manual_proof.sql lines 36-38 ("put it in ONE DO block"). Everything that must be atomic is therefore
-- ONE DO block at the end of the file: set_config('lock_timeout', '10s', true), LOCK TABLE public.mcdo_stores, LOCK TABLE
-- public.detachments, the repair UPDATE, then the four CREATE TRIGGERs. That single statement is why the locks cover the repair AND the trigger
-- creation: no store write and no direct detachments.store_code write can slip in between (a write already in flight waits for the locks
-- first, the repair then sees it committed).
-- The function definitions come BEFORE the block (a function without its trigger does nothing). Explicit BEGIN / COMMIT is not used.
--
-- p_client_id is McDonald's client id, passed by the caller (MCDO_CLIENT_ID in lib/mcdo-stores/constants.ts): that id exists on production
-- only, so it is a parameter rather than a literal. Reverting the app to the old code reopens the old direct-write races for the Stores
-- save, import and Undo paths in a window; D10 still coerces every direct copy write.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Store side: the copy follows the store. SECURITY DEFINER (the repo's trigger pattern, lint:trigger-rls): the writer may be a session
-- role that has no UPDATE on detachments. lock_timeout 5 s bounds only the detachment wait inside this function (D9).
CREATE OR REPLACE FUNCTION public.mcdo_stores_sync_detachment_code() RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_clear boolean := false;
  v_set boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_clear := OLD.detachment_id IS NOT NULL;
  ELSIF TG_OP = 'INSERT' THEN
    v_set := NEW.detachment_id IS NOT NULL;
  ELSE
    -- UPDATE (the trigger's WHEN guarantees detachment_id or store_code changed). A link that moved away clears the old detachment's
    -- copy; any linked result sets the new one's (a recode of a linked store lands here with detachment_id unchanged).
    v_clear := OLD.detachment_id IS NOT NULL AND OLD.detachment_id IS DISTINCT FROM NEW.detachment_id;
    v_set := NEW.detachment_id IS NOT NULL;
  END IF;

  -- One store moving D1 -> D2 touches two detachments: always in id order (multi-row statements fire per row in scan order, D1 covers that).
  IF v_clear AND v_set AND NEW.detachment_id < OLD.detachment_id THEN
    UPDATE public.detachments SET store_code = NEW.store_code WHERE id = NEW.detachment_id;
    UPDATE public.detachments SET store_code = NULL WHERE id = OLD.detachment_id AND store_code = OLD.store_code;
    RETURN NULL;
  END IF;

  IF v_clear THEN
    -- Only the code this store set (as mcdo_unlink_store); a different or already null copy is left alone.
    UPDATE public.detachments SET store_code = NULL WHERE id = OLD.detachment_id AND store_code = OLD.store_code;
  END IF;
  IF v_set THEN
    -- UNCONDITIONAL on purpose (D11): a link always locks its detachment, so classify and legacy writers serialize on that row.
    UPDATE public.detachments SET store_code = NEW.store_code WHERE id = NEW.detachment_id;
  END IF;
  RETURN NULL;
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_stores_sync_detachment_code() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Detachment side (D10, D12): a direct write of detachments.store_code is coerced to the derived value. It reads mcdo_stores WITHOUT locks
-- (a fresh READ COMMITTED snapshot per statement, taken after this row's lock, so it sees a link that committed while the write waited),
-- so it adds no lock-order edge. UPDATE-only (D12).
CREATE OR REPLACE FUNCTION public.detachments_derive_store_code() RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_code text;
BEGIN
  SELECT s.store_code INTO v_code FROM public.mcdo_stores s WHERE s.detachment_id = NEW.id;
  IF FOUND THEN
    -- a store is linked: its code, whatever was written (a clear or a wrong code both end here)
    NEW.store_code := v_code;
  ELSIF NEW.store_code IS NOT NULL THEN
    -- nothing linked: a clear is always allowed; a NEW code is never introduced (an existing copy is kept, D4)
    NEW.store_code := OLD.store_code;
  END IF;
  RETURN NEW;
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.detachments_derive_store_code() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The Stores-page save in one transaction (#2012).
--   p_link: 'keep' (fields only) | 'link' (p_detachment_id required) | 'unlink'.
--   p_fields: only the 13 EDITABLE_FIELDS keys (stores/types.ts), each applied only when its key is present (a JSON null writes NULL);
--             unknown keys are ignored. The server action trims and validates before the call.
-- Returns {status, ...}: 'ok' (+ agency, detachment_id, prior_detachment_id, agency_changed) | 'not_mcdo' | 'store_not_found' |
-- 'detachment_taken' (+ taken_by_code, taken_by_name, both may be null, D15) | 'bad_input'. Nothing is written on a refusal.
-- Lock order: the edited store (and, for a link, the store currently holding the target) in ONE ORDER BY id FOR UPDATE statement, then the
-- store UPDATE whose trigger takes the detachment, then the recon row. A link to the detachment the store is ALREADY on is a 'keep'
-- (no agency change, recon row kept). Moving a store D1 -> D2 is allowed; linking to a detachment that holds ANOTHER store is refused
-- (Reconcile is the place to move that one).
CREATE OR REPLACE FUNCTION public.mcdo_save_store(
  p_store_id uuid,
  p_client_id uuid,
  p_fields jsonb,
  p_link text,
  p_detachment_id uuid,
  p_editor uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_fields jsonb := coalesce(p_fields, '{}'::jsonb);
  v_client_id uuid;
  r record;
  v_found boolean := false;
  v_cur_det uuid;
  v_cur_agency text;
  v_holder boolean := false;
  v_holder_code text;
  v_holder_name text;
  v_eff text;
  v_new_agency text;
  v_agency_changed boolean;
  v_final_det uuid;
  v_cname text;
BEGIN
  IF p_link IS NULL OR p_link NOT IN ('keep', 'link', 'unlink') OR (p_link = 'link' AND p_detachment_id IS NULL) THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  IF p_link = 'link' THEN
    -- Plain read, no lock: the detachments row is only locked (by the store trigger) after the store rows.
    SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
    IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
      RETURN jsonb_build_object('status', 'not_mcdo');
    END IF;
  END IF;

  -- Lock the edited store and (link only) the store currently on the target, in id order, in ONE statement (a FOR loop: SELECT INTO would
  -- lock only the first row).
  FOR r IN
    SELECT s.id, s.store_code, s.store_name, s.detachment_id, s.agency
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR (p_link = 'link' AND s.detachment_id = p_detachment_id)
     ORDER BY s.id
       FOR UPDATE
  LOOP
    IF r.id = p_store_id THEN
      v_found := true;
      v_cur_det := r.detachment_id;
      v_cur_agency := r.agency;
    ELSE
      v_holder := true;
      v_holder_code := r.store_code;
      v_holder_name := r.store_name;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    RETURN jsonb_build_object('status', 'store_not_found');
  END IF;
  IF v_holder THEN
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END IF;

  -- A link to the detachment the store is already on is a fields-only save.
  v_eff := CASE WHEN p_link = 'link' AND v_cur_det IS NOT DISTINCT FROM p_detachment_id THEN 'keep' ELSE p_link END;

  v_new_agency := CASE
    WHEN v_fields ? 'agency' THEN v_fields ->> 'agency'
    WHEN v_eff = 'link' THEN 'Eaglewatch'
    WHEN v_eff = 'unlink' THEN CASE WHEN v_cur_agency = 'Eaglewatch' THEN NULL ELSE v_cur_agency END
    ELSE v_cur_agency
  END;
  v_agency_changed := NOT (v_fields ? 'agency') AND v_eff IN ('link', 'unlink') AND v_new_agency IS DISTINCT FROM v_cur_agency;
  v_final_det := CASE v_eff WHEN 'link' THEN p_detachment_id WHEN 'unlink' THEN NULL ELSE v_cur_det END;

  -- ONE store write; its trigger moves the copies. Another writer that put a DIFFERENT store on a free target between our read and our
  -- lock cannot be seen by the lock statement (a free detachment has no row to lock), so the 1:1 index is the arbiter (D8).
  BEGIN
    UPDATE public.mcdo_stores SET
      store_name      = CASE WHEN v_fields ? 'store_name'  THEN v_fields ->> 'store_name'  ELSE store_name  END,
      region          = CASE WHEN v_fields ? 'region'      THEN v_fields ->> 'region'      ELSE region      END,
      pc              = CASE WHEN v_fields ? 'pc'          THEN v_fields ->> 'pc'          ELSE pc          END,
      om_name         = CASE WHEN v_fields ? 'om_name'     THEN v_fields ->> 'om_name'     ELSE om_name     END,
      om_phone        = CASE WHEN v_fields ? 'om_phone'    THEN v_fields ->> 'om_phone'    ELSE om_phone    END,
      om_email        = CASE WHEN v_fields ? 'om_email'    THEN v_fields ->> 'om_email'    ELSE om_email    END,
      oc_name         = CASE WHEN v_fields ? 'oc_name'     THEN v_fields ->> 'oc_name'     ELSE oc_name     END,
      oc_phone        = CASE WHEN v_fields ? 'oc_phone'    THEN v_fields ->> 'oc_phone'    ELSE oc_phone    END,
      oc_email        = CASE WHEN v_fields ? 'oc_email'    THEN v_fields ->> 'oc_email'    ELSE oc_email    END,
      rgm_name        = CASE WHEN v_fields ? 'rgm_name'    THEN v_fields ->> 'rgm_name'    ELSE rgm_name    END,
      rgm_contact     = CASE WHEN v_fields ? 'rgm_contact' THEN v_fields ->> 'rgm_contact' ELSE rgm_contact END,
      rgm_email       = CASE WHEN v_fields ? 'rgm_email'   THEN v_fields ->> 'rgm_email'   ELSE rgm_email   END,
      agency          = v_new_agency,
      detachment_id   = v_final_det,
      manually_edited = true,
      edited_by       = p_editor,
      edited_at       = now(),
      updated_at      = now()
    WHERE id = p_store_id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique index (mcdo_stores_code_name_uq on a store_name patch) is a real error
    END IF;
    -- The update was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- A real link retires the "intentionally unlinked" classification (a no-op link, v_eff = keep, leaves it).
  IF v_eff = 'link' THEN
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id;
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'agency', v_new_agency,
    'detachment_id', v_final_det,
    'prior_detachment_id', v_cur_det,
    'agency_changed', v_agency_changed
  );
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Classify a detachment as non-store (#2046) under a lock on the detachments row, so a link that is committing cannot be followed by
-- a recon row on the now-linked detachment. FOR NO KEY UPDATE (D14): conflicts with the link's UPDATE of the row (so they serialize) but
-- not with the KEY SHARE locks child inserts (the recon row's FK) take. No store lock is taken, so the store -> detachment order holds.
-- Returns {status}: 'ok' | 'not_mcdo' | 'linked' (a store is linked: nothing written).
CREATE OR REPLACE FUNCTION public.mcdo_classify_detachment(
  p_detachment_id uuid,
  p_client_id uuid,
  p_classification text,
  p_note text,
  p_reviewer uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_client_id uuid;
BEGIN
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  IF NOT FOUND OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- A fresh READ COMMITTED snapshot after the lock: a link that committed while we waited is seen.
  IF EXISTS (SELECT 1 FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id) THEN
    RETURN jsonb_build_object('status', 'linked');
  END IF;

  INSERT INTO public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at, updated_at)
  VALUES (p_detachment_id, p_classification, p_note, p_reviewer, now(), now())
  ON CONFLICT (detachment_id) DO UPDATE
    SET classification = EXCLUDED.classification,
        note = EXCLUDED.note,
        reviewed_by = EXCLUDED.reviewed_by,
        reviewed_at = EXCLUDED.reviewed_at,
        updated_at = EXCLUDED.updated_at;

  RETURN jsonb_build_object('status', 'ok');
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_classify_detachment(uuid, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_classify_detachment(uuid, uuid, text, text, uuid) TO service_role;

COMMENT ON FUNCTION public.mcdo_stores_sync_detachment_code() IS
  'Trigger function (#2012 #2045): keeps detachments.store_code equal to the code of the store linked to the detachment, in the same statement as any link change, recode, insert or delete on mcdo_stores. A clear only nulls a copy still equal to the departing store''s code. SECURITY DEFINER, not executable by session roles.';
COMMENT ON FUNCTION public.detachments_derive_store_code() IS
  'Trigger function (#2012): a direct write of detachments.store_code is coerced to the linked store''s code; with no store linked a clear is allowed and a new code is never introduced. SECURITY DEFINER, not executable by session roles.';
COMMENT ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) IS
  'McDonald''s Stores-page save in one transaction (#2012): fields + link keep/link/unlink + agency default, refuses a detachment that holds another store, clears the recon row on a real link. Locks mcdo_stores (id order) then, through the trigger, detachments. service_role only.';
COMMENT ON FUNCTION public.mcdo_classify_detachment(uuid, uuid, text, text, uuid) IS
  'Classify a McDonald''s detachment as non-store (#2046): locks the detachments row, refuses while a store is linked, upserts the recon row. service_role only.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- THE ATOMIC PART: ONE DO block = ONE statement = one transaction, whatever applies the file (see MIGRATION LOCKING). The two table locks, the
-- one-time repair and the four CREATE TRIGGERs therefore happen with no store or detachment write able to slip in between (D7a). Static DDL inside plpgsql:
-- EXECUTE is not needed. The functions above are only code until these triggers exist.
DO $mig$
BEGIN
  -- D17: fail fast instead of queueing every writer behind the lock / the CREATE TRIGGER on the hot detachments table. Transaction-local.
  PERFORM set_config('lock_timeout', '10s', true);

  -- SHARE ROW EXCLUSIVE blocks every writer of mcdo_stores (their ROW EXCLUSIVE conflicts with it) and still lets readers through; a
  -- concurrent mcdo_unlink_store waits here and runs after, against the final state.
  LOCK TABLE public.mcdo_stores IN SHARE ROW EXCLUSIVE MODE;

  -- Then the detachments table, in the same mode CREATE TRIGGER ... ON public.detachments takes anyway (stores first, detachments second:
  -- the existing order, and still under the 10 s lock_timeout). Without it a direct `UPDATE detachments SET store_code` from the old app code
  -- that is uncommitted at the repair snapshot (or issued between the repair and the last CREATE TRIGGER) would commit unrepaired and
  -- uncoerced: the repair skips a pair whose committed copy still matches, and the derive trigger does not exist yet (PR #2074 round 1).
  LOCK TABLE public.detachments IN SHARE ROW EXCLUSIVE MODE;

  -- ONE-TIME REPAIR (D4): only LINKED pairs. A linked detachment is McDonald's by construction. Detachments with a copy and NO linked store
  -- are not touched. (Repeated verbatim in supabase/tests/mcdo_store_code_sync.test.sql, which proves it.)
  UPDATE public.detachments d
     SET store_code = s.store_code
    FROM public.mcdo_stores s
   WHERE s.detachment_id = d.id
     AND d.store_code IS DISTINCT FROM s.store_code;

  CREATE TRIGGER mcdo_stores_sync_code_upd
    AFTER UPDATE OF detachment_id, store_code ON public.mcdo_stores
    FOR EACH ROW
    WHEN (OLD.detachment_id IS DISTINCT FROM NEW.detachment_id OR OLD.store_code IS DISTINCT FROM NEW.store_code)
    EXECUTE FUNCTION public.mcdo_stores_sync_detachment_code();

  CREATE TRIGGER mcdo_stores_sync_code_ins
    AFTER INSERT ON public.mcdo_stores
    FOR EACH ROW
    WHEN (NEW.detachment_id IS NOT NULL)
    EXECUTE FUNCTION public.mcdo_stores_sync_detachment_code();

  CREATE TRIGGER mcdo_stores_sync_code_del
    AFTER DELETE ON public.mcdo_stores
    FOR EACH ROW
    WHEN (OLD.detachment_id IS NOT NULL)
    EXECUTE FUNCTION public.mcdo_stores_sync_detachment_code();

  CREATE TRIGGER detachments_derive_store_code_upd
    BEFORE UPDATE OF store_code ON public.detachments
    FOR EACH ROW
    WHEN (NEW.store_code IS DISTINCT FROM OLD.store_code)
    EXECUTE FUNCTION public.detachments_derive_store_code();
END
$mig$;
