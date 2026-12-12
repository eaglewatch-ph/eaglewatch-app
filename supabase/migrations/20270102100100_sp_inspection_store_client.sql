-- 20270102100100_sp_inspection_store_client.sql
--
-- SP inspections: the store must belong to the form's client (Part B of the inspection follow-ups, after 20270101100000).
--
-- The McDonald's and Planet Sports single-post inspection forms list only that client's single_post stores, and the two server actions
-- refuse anything else, but both store FKs reference detachments(id) alone: a direct PostgREST write by an SA could file either client's
-- store (or an operational one) in either table, and the per-table visit indexes would then accept one copy of the same visit in each.
--
-- This file REPLACES Part A's enforce_sp_inspection_dated_store() / trg_<table>_dated_store (20270101100000) with ONE function and ONE
-- trigger per table: BEFORE INSERT OR UPDATE OF sa_id, store_id, visit_date, start_time, end_time, deleted_at, trg_<table>_store_client -> public.enforce_sp_inspection_store_client(
-- <client name>). For an authenticated session (JWT role claim; service_role and the privileged connection are trusted, as the owner-column
-- guards) it keeps Part A's rules unchanged and adds the client check:
--   * a dated row with no store is refused (23514): an INSERT with visit_date set and store_id NULL, or an UPDATE that CLEARS a stored store
--     or gives a store-less row a date (an unchanged edit of an already store-less dated row is fine). Exempt: the FK's ON DELETE SET NULL,
--     recognised by the old store's detachment row no longer existing (by existence, not role).
--   * NEW: a non-NULL store_id, on INSERT or on an UPDATE that CHANGES it (so a row whose store was later moved or retagged stays editable),
--     whose detachment is not status 'single_post' (the pickers' filter) or whose client_id is not this table's client, is refused (23514).
--   * NEW: any non-NULL store when this table's client is not configured is refused (23514, "not set up"): clients.name 'McDonalds' /
--     'Planet Sports', the EARLIEST row by (created_at, id), the same resolution the actions and pages use (spInspectionClient). Fail closed.
--     A client rename therefore stops filing; updateClient refuses renaming those two clients away or onto the reserved names
--     (SP_INSPECTION_CLIENT_NAMES in lib/sa-inspections/visit-fields.ts, the one list this header cites).
--   * R1-B2: the detachment row is read FOR SHARE, so a concurrent client / status update of that store waits for this filing to commit (or
--     the filing waits for it) instead of committing between the check and the filing. A lock is not testable in one pgTAP session: the
--     existing allow / deny cases prove the read still returns the same values.
--   * R1-B1: the two tables each have their own visit index (uq_<table>_sa_visit_once), so after a store moves between the two clients the
--     OTHER form would accept the identical visit. For every role (as the indexes do), on INSERT and on an UPDATE that changes the store,
--     date, times or un-deletes a live dated row, the trigger refuses (23505, message naming uq_sp_inspection_sa_visit_once, which the
--     actions' isDuplicateVisit already maps to MSG_VISIT_ALREADY_FILED / MSG_VISIT_EDIT_COLLIDES) when the OTHER table holds a live dated row
--     with the same sa_id, store_id, visit_date, start_time and end_time. The two tables are serialised per visit by a transaction advisory
--     lock on a hash of that key, taken before the check. The trigger now also fires on UPDATE OF sa_id, start_time, end_time, deleted_at (R2-B1: an admin may re-attribute a row to another SA, which
--     can make it the same visit as the other form's row; sa_id is part of the changed-row comparison too).
--   * R2-B2: the advisory lock does not refresh a REPEATABLE READ / SERIALIZABLE snapshot, so the cross-form read could miss a row another
--     writer just committed. When the cross-form check would run in any isolation level but read committed, the trigger raises P0001
--     'sp_inspection_isolation: ...' (not 40001, which PostgREST would retry without bound; the same refusal the one-holder-per-account and master
--     sheet link guards use). The app and PostgREST always write read committed. Proven in supabase/tests/sp_inspection_store_client_isolation.test.sql.
-- SECURITY DEFINER (the caller may not read the other client's detachments / clients), search_path = '', EXECUTE revoked from PUBLIC, anon
-- and authenticated (a trigger needs no EXECUTE grant). It only reads.
--
-- R1-B3 (+ R2-B3: also UPDATE OF created_at, id, which order the duplicates): a second trigger function, enforce_sp_reserved_client_names(),
-- BEFORE INSERT OR UPDATE OF name, created_at, id OR DELETE on public.clients
-- (SECURITY DEFINER, search_path = '', EXECUTE revoked, same JWT-role test: only an authenticated session is refused; service_role and the
-- privileged connection are trusted). It refuses (23514) renaming a 'McDonalds' / 'Planet Sports' row away, renaming or inserting a row ONTO
-- either name, and deleting such a row: the admin_update / delete policies would otherwise let an admin do it through PostgREST and stop
-- every SP filing (updateClient / deleteClient refuse the same in the app). An update that keeps the name is untouched.
--
-- Why replace rather than extend the Part A function in place: it now does more than "dated needs store", and one function + one trigger
-- per table leaves no two triggers to keep in step. Trigger order: trg_<table>_store_client sorts AFTER _owner_column_guard (Part A's
-- _dated_store sorted before it), so only which error surfaces first changes; both still fire before _visit_dates_guard.
--
-- PRE-APPLY CHECK (read-only, R4-F1): exactly ONE clients row named 'McDonalds' and ONE named 'Planet Sports'; every single_post store the
-- pickers list hangs off that row (list every single_post detachment WITH its client NAME, plus any detachment named like a McDonald's /
-- Planet Sports store under another client, not only the stores of the resolved id); and no live SP row whose store is another client's or
-- non-single_post (those rows stay editable, since the check runs only on a store change, but list them). The trigger and the actions
-- resolve the earliest row and fail closed without one, so a missing or renamed client row would stop all filing.
--
-- LOCKS: the swap, the clients trigger and the old-function drop run in ONE DO block (a single statement, atomic even when the file is applied statement by
-- statement), which sets lock_timeout (3 s) and transaction_timeout (20 s) INSIDE it exactly as 20270101100000 does (a top-level SET LOCAL
-- is a no-op then). DROP TRIGGER / CREATE OR REPLACE TRIGGER take a brief lock on each table; if a wait times out nothing applied,
-- re-apply in a quiet minute. DROP FUNCTION stays RESTRICT (no CASCADE): it fails loudly if anything else still uses the old function.
-- Every statement is idempotent. SAFE BEFORE the code deploys: the stricter check is in the database only; old code that posts an
-- own-client single_post store is unaffected.
--
-- Rollback (restores Part A exactly): recreate Part A's function from 20270101100000 (CREATE OR REPLACE FUNCTION
--   public.enforce_sp_inspection_dated_store() ... , then REVOKE ALL ON FUNCTION public.enforce_sp_inspection_dated_store() FROM PUBLIC, anon,
--   authenticated), recreate its two triggers (CREATE TRIGGER trg_sa_inspections_sp_dated_store / trg_sa_inspections_planet_sports_sp_dated_store
--   BEFORE INSERT OR UPDATE OF store_id, visit_date ... EXECUTE FUNCTION public.enforce_sp_inspection_dated_store()), then DROP TRIGGER
--   trg_sa_inspections_sp_store_client ON public.sa_inspections_sp; DROP TRIGGER trg_sa_inspections_planet_sports_sp_store_client ON
--   public.sa_inspections_planet_sports_sp; DROP FUNCTION public.enforce_sp_inspection_store_client(); then DROP TRIGGER
--   trg_clients_reserved_sp_names ON public.clients; DROP FUNCTION public.enforce_sp_reserved_client_names().

CREATE OR REPLACE FUNCTION public.enforce_sp_inspection_store_client()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_client uuid;
  v_store_client uuid;
  v_store_status text;
  v_dup boolean;
BEGIN
  -- R1-B1: the same visit must not be live on both SP forms (each table's own index cannot see the other). Every role, like the indexes.
  IF NEW.store_id IS NOT NULL AND NEW.visit_date IS NOT NULL AND NEW.deleted_at IS NULL
     AND (TG_OP = 'INSERT'
          OR ROW(NEW.sa_id, NEW.store_id, NEW.visit_date, NEW.start_time, NEW.end_time, NEW.deleted_at)
             IS DISTINCT FROM ROW(OLD.sa_id, OLD.store_id, OLD.visit_date, OLD.start_time, OLD.end_time, OLD.deleted_at)) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('sp_visit_cross:' || NEW.sa_id::text || ':' || NEW.store_id::text || ':' || NEW.visit_date::text
                                                   || ':' || coalesce(NEW.start_time::text, '') || ':' || coalesce(NEW.end_time::text, ''), 0));
    -- R2-B2: the advisory lock orders the two writers but does not refresh a REPEATABLE READ / SERIALIZABLE snapshot, so the read below could
    -- miss a row the other writer has just committed. App / PostgREST writes are read committed; any other isolation level is refused.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'sp_inspection_isolation: This inspection cannot be saved in a repeatable-read or serializable transaction. Use a normal (read committed) transaction.';
    END IF;
    IF TG_TABLE_NAME = 'sa_inspections_sp' THEN
      SELECT EXISTS (SELECT 1 FROM public.sa_inspections_planet_sports_sp o WHERE o.deleted_at IS NULL AND o.sa_id = NEW.sa_id
                     AND o.store_id = NEW.store_id AND o.visit_date = NEW.visit_date AND o.start_time = NEW.start_time AND o.end_time = NEW.end_time)
        INTO v_dup;
    ELSE
      SELECT EXISTS (SELECT 1 FROM public.sa_inspections_sp o WHERE o.deleted_at IS NULL AND o.sa_id = NEW.sa_id
                     AND o.store_id = NEW.store_id AND o.visit_date = NEW.visit_date AND o.start_time = NEW.start_time AND o.end_time = NEW.end_time)
        INTO v_dup;
    END IF;
    IF v_dup THEN
      RAISE EXCEPTION 'This visit is already filed on the other SP inspection form (uq_sp_inspection_sa_visit_once).' USING ERRCODE = '23505';
    END IF;
  END IF;

  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF NEW.store_id IS NULL THEN
    IF NEW.visit_date IS NOT NULL THEN
      IF TG_OP = 'INSERT' THEN
        RAISE EXCEPTION 'A dated inspection needs a store.' USING ERRCODE = '23514';
      END IF;
      -- UPDATE: refused when it CLEARS a stored store or DATES a store-less row; a dated store-less row (its store was deleted earlier)
      -- may still be edited unchanged. Exempt: the FK's ON DELETE SET NULL, recognised by the old store's detachment row being gone
      -- (by existence, not role: an admin's delete can carry an authenticated JWT).
      IF (OLD.store_id IS NOT NULL OR OLD.visit_date IS NULL)
         AND NOT (OLD.store_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = OLD.store_id)) THEN
        RAISE EXCEPTION 'A dated inspection needs a store.' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- An UPDATE that keeps the stored store passes (a store later moved or retagged must not block an unrelated edit).
  IF TG_OP = 'UPDATE' AND NEW.store_id IS NOT DISTINCT FROM OLD.store_id THEN
    RETURN NEW;
  END IF;

  SELECT c.id INTO v_client FROM public.clients c WHERE c.name = TG_ARGV[0] ORDER BY c.created_at, c.id LIMIT 1;
  IF v_client IS NULL THEN
    RAISE EXCEPTION 'The client for this inspection is not set up. Ask an admin to fix it.' USING ERRCODE = '23514';
  END IF;

  -- FOR SHARE (R1-B2): a concurrent client / status update of this store waits until this filing commits.
  SELECT d.client_id, d.status INTO v_store_client, v_store_status FROM public.detachments d WHERE d.id = NEW.store_id FOR SHARE;
  IF v_store_status IS DISTINCT FROM 'single_post' OR v_store_client IS DISTINCT FROM v_client THEN
    RAISE EXCEPTION 'That store does not belong to the client of this inspection.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$fn$;

REVOKE ALL ON FUNCTION public.enforce_sp_inspection_store_client() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_sp_reserved_client_names()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_msg constant text := 'This company''s name is used by the McDonald''s and Planet Sports inspection forms and can''t be changed here. Ask the developers.';
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.name IN ('McDonalds', 'Planet Sports') THEN
      RAISE EXCEPTION '%', v_msg USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    -- R2-B3: the form's client is the EARLIEST row of its name by (created_at, id), so changing either on a reserved row (or onto one) could
    -- switch the form to a same-name duplicate: refused like a rename.
    IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.id IS DISTINCT FROM OLD.id)
       AND (OLD.name IN ('McDonalds', 'Planet Sports') OR NEW.name IN ('McDonalds', 'Planet Sports')) THEN
      RAISE EXCEPTION '%', v_msg USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.name IN ('McDonalds', 'Planet Sports') THEN
    RAISE EXCEPTION '%', v_msg USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$fn$;

REVOKE ALL ON FUNCTION public.enforce_sp_reserved_client_names() FROM PUBLIC, anon, authenticated;

DO $swap$
DECLARE
  v_t text;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  FOREACH v_t IN ARRAY ARRAY['sa_inspections_sp', 'sa_inspections_planet_sports_sp'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', 'trg_' || v_t || '_dated_store', v_t);
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE INSERT OR UPDATE OF sa_id, store_id, visit_date, start_time, end_time, deleted_at ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_sp_inspection_store_client(%L)',
      'trg_' || v_t || '_store_client', v_t, CASE v_t WHEN 'sa_inspections_sp' THEN 'McDonalds' ELSE 'Planet Sports' END);
  END LOOP;

  CREATE OR REPLACE TRIGGER trg_clients_reserved_sp_names
    BEFORE INSERT OR UPDATE OF name, created_at, id OR DELETE ON public.clients
    FOR EACH ROW EXECUTE FUNCTION public.enforce_sp_reserved_client_names();

  -- RESTRICT (no CASCADE): fails loudly if anything else still depends on the Part A function. IF EXISTS so a re-apply is harmless.
  DROP FUNCTION IF EXISTS public.enforce_sp_inspection_dated_store();
END $swap$;
