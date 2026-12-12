-- 20261010090000_detachments_sa_column_guard.sql
-- Store-shift follow-ups 3, spec §4: an SA may change only a store's four duty-window columns by a direct
-- (PostgREST) write. Policy "detachments: sa_update" lets an SA update ANY column of any store of a client they
-- supervise; every SA screen already writes through SECURITY DEFINER RPCs (sa_save_duty_shift; the store-group RPCs
-- of 20261005120000), so the only exposure was a raw PATCH with an SA token. A column GRANT is a no-op here
-- (authenticated holds table-level UPDATE, 20260530010100), hence a BEFORE UPDATE trigger.
--
-- Why current_user, not the JWT role claim (a deliberate, reviewed deviation from CLAUDE.md invariant #17):
-- #17's advice is for SECURITY DEFINER guards, where current_user is always the definer. This guard is SECURITY
-- INVOKER, so current_user is 'authenticated' (or 'anon', closed here as defence in depth; anon holds no UPDATE grant) for a
-- raw PostgREST write and the definer for ANY definer RPC. The JWT
-- claim and auth.uid() both persist inside a definer RPC, so the sibling guards' shapes
-- (trg_detachments_guard_client_id: definer + claim; detachments_termination_guard: invoker + auth.uid()) would block
-- the store-group RPCs unless store_group / sa_name_raw were allowlisted — which would reopen them to raw PATCH,
-- bypassing can_edit_store_groups. Never "fix" this by allowlisting those columns.
-- Fallback if current_user is ever rejected: the RPC-flag pattern of 20261007140000 (current_setting(...)).
-- No exemption for columns another trigger rewrites: the option-list canonicaliser only rewrites city/uniform_type/
-- geocode_stale when the caller changed city or uniform_type (already refused), and the termination guard's
-- end_date clear runs only on an admin reactivation (admins pass before the comparison).
-- Ordering fragility: triggers fire alphabetically and this one sorts late. A future BEFORE trigger that sorts earlier and
-- ALWAYS rewrites some column would make every SA window PATCH fail 42501; the window-write assertion in
-- supabase/tests/detachments_sa_column_guard.test.sql catches that in CI.
--
-- Reach, measured on the replayed catalog: the SECURITY INVOKER lifecycle RPCs save_detachment_lifecycle,
-- set_detachment_status and undo_detachment_status_batch (EXECUTE granted to authenticated) also write status /
-- start_date / end_date as the caller. Their only app callers are admin-gated; for an SA token the termination guard
-- already refuses status/end_date, and this guard now also refuses the start_date write that save_detachment_lifecycle
-- let an SA make. No legitimate SA flow changes (inventory: docs/superpowers/plans/2026-10-09-store-shifts-followups-3.inventory.md).
--
-- Rollback (restores today's state exactly; owner's go only):
--   DROP TRIGGER trg_detachments_guard_sa_columns ON public.detachments;
--   DROP FUNCTION public.detachments_guard_sa_columns();

CREATE OR REPLACE FUNCTION public.detachments_guard_sa_columns()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_allowed constant text[] := ARRAY['duty_ds_start', 'duty_ds_end', 'duty_ns_start', 'duty_ns_end'];
BEGIN
  -- service_role, migrations/crons and every SECURITY DEFINER function (current_user = its owner) pass; a signed-in
  -- ('authenticated') or anonymous ('anon') caller is judged below (fail closed).
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  -- Active admins pass (same check as detachments_termination_guard).
  IF public.is_active_user() AND public.is_admin() THEN
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - v_allowed) IS DISTINCT FROM (to_jsonb(OLD) - v_allowed) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'An SA may only change a store''s duty windows.';
  END IF;
  RETURN NEW;
END
$$;

-- Trigger functions need no EXECUTE for callers; born-closed convention all the same.
REVOKE ALL ON FUNCTION public.detachments_guard_sa_columns() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detachments_guard_sa_columns() TO service_role;

DROP TRIGGER IF EXISTS trg_detachments_guard_sa_columns ON public.detachments;
CREATE TRIGGER trg_detachments_guard_sa_columns
  BEFORE UPDATE ON public.detachments
  FOR EACH ROW EXECUTE FUNCTION public.detachments_guard_sa_columns();
