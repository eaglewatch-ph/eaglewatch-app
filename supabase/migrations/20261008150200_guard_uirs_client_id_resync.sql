-- Keep guard_uirs.client_id in step when a store or detachment changes client.
--
-- 20260906090000 derives guard_uirs.client_id with a BEFORE trigger on the UIR's own
-- store_id / detachment_id. It never fires when the PARENT moves: an admin who
-- re-homes a detachment (or store) to another client leaves every existing UIR on
-- the old client_id, and the head-SA UIR scope (lib/uir/queue-filters.ts
-- buildSaScopeOr) rides on client_id, so the former client's head SA keeps seeing
-- them. Fix at the root: the parent's client change recomputes its UIRs.
--
-- Precedence (ONE definition, restated by the derivation, both resyncs and the backfill below), the same
-- ancestry the head-SA access check uses (lib/sa-scope/head.ts loadHeadStores: store.clients ??
-- store.detachments.clients):
--   1. the UIR's store's own client_id
--   2. the client of the store's detachment (stores.detachment_id) -- a store with no client of its own
--      that hangs off a headed detachment IS in the head's scope, so its store-only UIR must be too
--   3. the client of the UIR's own detachment_id
-- (20260906090000 only had 1 and 3, so a store-only UIR on a client-less store got client_id NULL: the head
-- SA's detail page admitted it but history/export, which filter on guard_uirs.client_id, dropped it.)
--
-- A client_id-only UPDATE is silent: guard_uirs has no updated_at; trg_guard_uirs_client_id re-derives
-- the same value (it now also fires on UPDATE OF client_id, below); trg_narrative_rev only bumps on a
-- narrative column; trg_narrative_history is gated by a WHEN on the narrative columns.
--
-- SECURITY DEFINER (pinned search_path, closed to every session role): the admin moving a
-- detachment must succeed even when their RLS could not update every guard_uirs row, and
-- guard_uirs has RLS on. Reachable only as a bound trigger. Same house pattern as
-- record_narrative_history().

-- ── Race: a UIR insert vs. a concurrent parent move ──────────────────────────────────────
-- The resync triggers below only see COMMITTED guard_uirs rows. If a guard INSERTs a UIR (client read
-- from the detachment = A, transaction still open) while an admin moves that detachment to B, the move
-- commits first, its resync UPDATE cannot see the uncommitted row, and the UIR then commits with A for
-- good — client A's head SA keeps seeing it. The FK check does not help: it takes FOR KEY SHARE on the
-- parent, which does not conflict with the mover's plain UPDATE (FOR NO KEY UPDATE, client_id is not a key).
-- Fix: the derivation locks the parent rows it READS with FOR SHARE. FOR SHARE conflicts with the mover's
-- FOR NO KEY UPDATE, so both orders serialise:
--   insert first -> the move waits for the insert to commit, then its resync sees the row and rewrites it;
--   move first   -> the insert waits for the move to commit, then reads the NEW client (READ COMMITTED
--                   re-reads the updated parent row).
-- Only the rows the derivation actually reads are locked (the store; its detachment only when the store
-- gave no client; the UIR's own detachment only when neither did), so a parent that cannot change the
-- answer is never locked. Lock order is always store -> store's detachment -> own detachment.
--
-- WHY SECURITY DEFINER: FOR SHARE needs UPDATE privilege on the locked table AND the row must pass the
-- UPDATE policies. The inserting roles (guards, SAs filing UIRs) have neither on stores/detachments (stores:
-- admin write only; detachments: admin write + sa_update), and under RLS a FOR SHARE the role may not
-- update silently locks NOTHING and returns no row (client_id would come out NULL). So the function runs
-- as its owner. Blast radius: it reads two columns of two parent rows keyed by the NEW row's own ids,
-- takes row locks, writes nothing and returns NEW; no dynamic SQL; search_path pinned (it replaces the
-- old proconfig, which was only search_path=public); EXECUTE closed to every session role below. A trigger
-- function is never called through EXECUTE by the firing role, and `returns trigger` cannot be called
-- directly anyway. Same house pattern as record_narrative_history() / the resync functions below.
CREATE OR REPLACE FUNCTION public.guard_uirs_set_client_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_client    uuid;
  v_store_det uuid;
BEGIN
  IF NEW.store_id IS NOT NULL THEN
    SELECT s.client_id, s.detachment_id INTO v_client, v_store_det FROM public.stores s WHERE s.id = NEW.store_id FOR SHARE;
  END IF;
  IF v_client IS NULL AND v_store_det IS NOT NULL THEN
    SELECT d.client_id INTO v_client FROM public.detachments d WHERE d.id = v_store_det FOR SHARE;
  END IF;
  IF v_client IS NULL AND NEW.detachment_id IS NOT NULL THEN
    SELECT d.client_id INTO v_client FROM public.detachments d WHERE d.id = NEW.detachment_id FOR SHARE;
  END IF;
  NEW.client_id := v_client;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_uirs_set_client_id() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.guard_uirs_set_client_id() TO service_role;

-- client_id is DERIVED, never written by a caller: it is the head-SA scope column (history, export and
-- the UIR queue filter on it), so a PATCH that sets client_id alone (20260906090000's trigger fired only
-- on UPDATE OF store_id, detachment_id) could move a UIR out of its client's queue or into another's.
-- Re-derive on every UPDATE that names client_id too. The resync UPDATEs above re-fire it and get the
-- same value (same precedence, parents already updated in that transaction); no recursion (it writes
-- only NEW.client_id).
DROP TRIGGER IF EXISTS trg_guard_uirs_client_id ON public.guard_uirs;
CREATE TRIGGER trg_guard_uirs_client_id
  BEFORE INSERT OR UPDATE OF store_id, detachment_id, client_id ON public.guard_uirs
  FOR EACH ROW EXECUTE FUNCTION public.guard_uirs_set_client_id();

CREATE OR REPLACE FUNCTION public.stores_resync_uir_client_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  UPDATE public.guard_uirs u
  SET client_id = COALESCE(
        NEW.client_id,
        (SELECT d.client_id FROM public.detachments d WHERE d.id = NEW.detachment_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      )
  WHERE u.store_id = NEW.id
    AND u.client_id IS DISTINCT FROM COALESCE(
        NEW.client_id,
        (SELECT d.client_id FROM public.detachments d WHERE d.id = NEW.detachment_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      );
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.detachments_resync_uir_client_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  -- Two sets: UIRs anchored to this detachment itself, and store-anchored UIRs whose store has no client of
  -- its own and hangs off this detachment (precedence tier 2). The full 3-tier answer is recomputed for both.
  UPDATE public.guard_uirs u
  SET client_id = COALESCE(
        (SELECT s.client_id FROM public.stores s WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.stores s JOIN public.detachments d ON d.id = s.detachment_id WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      )
  WHERE (u.detachment_id = NEW.id
         OR u.store_id IN (SELECT s.id FROM public.stores s WHERE s.detachment_id = NEW.id AND s.client_id IS NULL))
    AND u.client_id IS DISTINCT FROM COALESCE(
        (SELECT s.client_id FROM public.stores s WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.stores s JOIN public.detachments d ON d.id = s.detachment_id WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      );
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.stores_resync_uir_client_id()      FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.detachments_resync_uir_client_id() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.stores_resync_uir_client_id()      TO service_role;
GRANT  EXECUTE ON FUNCTION public.detachments_resync_uir_client_id() TO service_role;

DROP TRIGGER IF EXISTS trg_stores_resync_uir_client_id ON public.stores;
CREATE TRIGGER trg_stores_resync_uir_client_id
  AFTER UPDATE OF client_id, detachment_id ON public.stores
  FOR EACH ROW
  WHEN (OLD.client_id IS DISTINCT FROM NEW.client_id OR OLD.detachment_id IS DISTINCT FROM NEW.detachment_id)
  EXECUTE FUNCTION public.stores_resync_uir_client_id();

DROP TRIGGER IF EXISTS trg_detachments_resync_uir_client_id ON public.detachments;
CREATE TRIGGER trg_detachments_resync_uir_client_id
  AFTER UPDATE OF client_id ON public.detachments
  FOR EACH ROW
  WHEN (OLD.client_id IS DISTINCT FROM NEW.client_id)
  EXECUTE FUNCTION public.detachments_resync_uir_client_id();

-- ── Only an admin may re-home a detachment ───────────────────────────────────────────────
-- "detachments: sa_update" lets an SA update any detachment of a client in sa_supervised_client_ids(),
-- and its WITH CHECK only asks that the NEW client_id is also in that set. Head grants widened the set, so
-- an SA who heads client X and supervises client Y could PATCH an X detachment to Y through PostgREST
-- (and the resync above would then drag its UIRs along). Re-homing is an admin action (the admin UI runs
-- as an admin-role session), so close it with a column guard — same shape as
-- enforce_biometric_violation_supervisor_columns (20260530010200): branch on the JWT role claim (the
-- function is SECURITY DEFINER, so current_user is the definer), let service_role / no-JWT callers
-- (migrations, seeds, crons) and admins through, refuse every other session. stores has no SA update
-- policy (only "stores: admin write"), so it needs no guard.
CREATE OR REPLACE FUNCTION public.detachments_guard_client_id_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.roles && ARRAY['admin']::text[]) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Only an admin may change a detachment''s client.'
    USING ERRCODE = '42501';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.detachments_guard_client_id_change() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.detachments_guard_client_id_change() TO service_role;

DROP TRIGGER IF EXISTS trg_detachments_guard_client_id ON public.detachments;
CREATE TRIGGER trg_detachments_guard_client_id
  BEFORE UPDATE OF client_id ON public.detachments
  FOR EACH ROW
  WHEN (OLD.client_id IS DISTINCT FROM NEW.client_id)
  EXECUTE FUNCTION public.detachments_guard_client_id_change();

-- Heal rows already stale. Same shape as the 20260906090000 backfill: generic (no ids, no
-- row-count assertion), so a from-zero replay updates nothing.
UPDATE public.guard_uirs u
SET client_id = COALESCE(
      (SELECT s.client_id FROM public.stores      s WHERE s.id = u.store_id),
      (SELECT d.client_id FROM public.stores s JOIN public.detachments d ON d.id = s.detachment_id WHERE s.id = u.store_id),
      (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
    )
WHERE u.client_id IS DISTINCT FROM COALESCE(
      (SELECT s.client_id FROM public.stores      s WHERE s.id = u.store_id),
      (SELECT d.client_id FROM public.stores s JOIN public.detachments d ON d.id = s.detachment_id WHERE s.id = u.store_id),
      (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
    );
