-- supabase/migrations/20261010100000_sa_soundoff_corrections_schema.sql
--
-- SA payroll PR 4a (A of 2): the corrections data model and the provenance guard.
-- WHY. Nobody can change a sound-off's time or add a missing End in-app, so open
-- duties block Submit with no fix. Corrections are applied by a service-role-only
-- RPC (migration B) under the per-SA lock; this migration adds what it stands on:
--   * sa_soundoff_corrections: one row per request/fix, with the before/after row
--     images, so every fix is reversible and attributable. Born CLOSED: sessions
--     may only SELECT (own record incl. linked logins, or admin). The INSERT
--     policy for the SA request flow ships with PR 4b, with its tests.
--   * sa_soundoffs.created_by_correction_id: marks rows an admin ADDED.
--   * Provenance guard: no signed-in session — admins included — may change a
--     sound-off's submitted_at, sa_id, submitted_by or created_by_correction_id
--     (time changes only via corrections), nor INSERT created_by_correction_id.
--     JWT-role pattern of 20260530010200 (NOT 20260530010100, which branched on
--     current_user and bypassed for everyone). service_role / no-JWT pass.
--     SECURITY INVOKER: it reads no table (precedent: 20260930170000).
-- Safe to apply before or after the code deploy: no existing writer changes these
-- columns (audited in Task 0 step 4 of the PR 4a plan).

-- BEGIN SCHEMA
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.sa_soundoffs
  ADD COLUMN IF NOT EXISTS created_by_correction_id uuid;

CREATE TABLE IF NOT EXISTS public.sa_soundoff_corrections (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id               uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  soundoff_id         uuid        NOT NULL REFERENCES public.sa_soundoffs(id) ON DELETE CASCADE,
  kind                text        NOT NULL CHECK (kind IN ('correct_time','add_end','add_start','mark_day_off','trash')),
  proposed_at         timestamptz,
  reason              text        NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  status              text        NOT NULL DEFAULT 'requested'
                                  CHECK (status IN ('requested','applied','rejected','cancelled','reverted')),
  requested_by        uuid        NOT NULL REFERENCES auth.users(id),
  requested_at        timestamptz NOT NULL DEFAULT now(),
  decided_by          uuid        REFERENCES auth.users(id),
  decided_at          timestamptz,
  decision_note       text        CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  target_snapshot     jsonb       NOT NULL,   -- ms-precision image at request (sa_soundoff_image_ms)
  before              jsonb,                  -- exact row images changed at apply
  after               jsonb,                  -- exact row images after apply (incl. a created row)
  created_soundoff_id uuid        REFERENCES public.sa_soundoffs(id) ON DELETE SET NULL,
  reverted_by         uuid        REFERENCES auth.users(id),
  reverted_at         timestamptz,
  revert_reason       text        CHECK (revert_reason IS NULL OR char_length(revert_reason) <= 500),
  CONSTRAINT sa_soundoff_corrections_time_kind
    CHECK ((kind IN ('correct_time','add_end','add_start')) = (proposed_at IS NOT NULL)),
  CONSTRAINT sa_soundoff_corrections_reverted_stamp
    -- status = 'reverted' <=> all three revert stamps are set (each one on its own, so a half-stamped row of any status is refused)
    CHECK ((status = 'reverted') = (reverted_at IS NOT NULL)
       AND (status = 'reverted') = (reverted_by IS NOT NULL)
       AND (status = 'reverted') = (revert_reason IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS sa_soundoff_corrections_one_requested
  ON public.sa_soundoff_corrections (soundoff_id) WHERE status = 'requested';
CREATE INDEX IF NOT EXISTS sa_soundoff_corrections_sa_status_idx
  ON public.sa_soundoff_corrections (sa_id, status);
CREATE INDEX IF NOT EXISTS sa_soundoff_corrections_soundoff_idx
  ON public.sa_soundoff_corrections (soundoff_id);
CREATE INDEX IF NOT EXISTS sa_soundoff_corrections_created_idx
  ON public.sa_soundoff_corrections (created_soundoff_id) WHERE created_soundoff_id IS NOT NULL;

DO $fk$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sa_soundoffs_created_by_correction_fk') THEN
    ALTER TABLE public.sa_soundoffs
      ADD CONSTRAINT sa_soundoffs_created_by_correction_fk
      FOREIGN KEY (created_by_correction_id) REFERENCES public.sa_soundoff_corrections(id) ON DELETE SET NULL;
  END IF;
END $fk$;
CREATE INDEX IF NOT EXISTS sa_soundoffs_created_by_correction_idx
  ON public.sa_soundoffs (created_by_correction_id) WHERE created_by_correction_id IS NOT NULL;

ALTER TABLE public.sa_soundoff_corrections ENABLE ROW LEVEL SECURITY;

-- DROP + CREATE sit inside a DO block: the Supabase MCP apply path refuses a TOP-LEVEL DROP ("Invalid or expired
-- requestState"), and prod must run exactly this file. On prod the DROP is a no-op (the table is new).
DO $pol$ BEGIN
  DROP POLICY IF EXISTS "sa_soundoff_corrections: read own or admin" ON public.sa_soundoff_corrections;
  CREATE POLICY "sa_soundoff_corrections: read own or admin" ON public.sa_soundoff_corrections
    FOR SELECT TO authenticated
    USING (
      (SELECT is_active_user())
      AND (
        sa_id IN (SELECT e.id FROM public.employees e
                  WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
        OR (SELECT is_admin())
      )
    );
END $pol$;

REVOKE ALL ON public.sa_soundoff_corrections FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.sa_soundoff_corrections TO authenticated;
GRANT ALL    ON public.sa_soundoff_corrections TO service_role;

CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_provenance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  -- Keys on the JWT role claim, NOT current_user (a SECURITY INVOKER trigger sees the caller's role, but a claim
  -- is what the API stamps on every session request). An ABSENT claim (cron, migrations, psql) and service_role
  -- (the correction RPCs, after their own gates) pass ON PURPOSE: those are the only writers allowed to move a
  -- sound-off's time or owner. An RI cascade keeps the CALLER's claim: an authenticated employee hard-delete still
  -- succeeds only because that cascade deletes the SA's sound-offs before the corrections' SET NULL reaches them
  -- (pinned by a schema arm; a direct authenticated `created_by_correction_id = NULL` update is refused).
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by_correction_id IS NOT NULL THEN
      RAISE EXCEPTION 'created_by_correction_id is set by payroll corrections only.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
  OR NEW.sa_id        IS DISTINCT FROM OLD.sa_id
  OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
  OR NEW.created_by_correction_id IS DISTINCT FROM OLD.created_by_correction_id THEN
    RAISE EXCEPTION 'A sound-off''s time and owner can only be changed through a payroll correction.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_soundoff_provenance() FROM PUBLIC, anon, authenticated;

DO $trg$ BEGIN   -- inside DO for the same reason as the policy above
  DROP TRIGGER IF EXISTS trg_sa_soundoffs_provenance_guard ON public.sa_soundoffs;
  CREATE TRIGGER trg_sa_soundoffs_provenance_guard
    BEFORE INSERT OR UPDATE OF submitted_at, sa_id, submitted_by, created_by_correction_id
    ON public.sa_soundoffs
    FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_provenance();
END $trg$;

-- Postcondition (house pattern: accumulate, raise once). Reads the catalog, not the repo.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_pols int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.sa_soundoff_corrections'::regclass AND relrowsecurity) THEN
    problems := problems || 'RLS is not enabled on sa_soundoff_corrections'::text;
  END IF;
  SELECT count(*) INTO v_pols FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections';
  IF v_pols <> 1 THEN problems := problems || format('expected exactly 1 policy on sa_soundoff_corrections, found %s', v_pols); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections' AND qual LIKE '%is_active_user%' AND qual LIKE '%is_admin%') THEN
    problems := problems || 'read policy lacks the is_active_user / is_admin gates'::text;
  END IF;
  IF has_table_privilege('anon', 'public.sa_soundoff_corrections', 'SELECT') THEN problems := problems || 'anon can SELECT corrections'::text; END IF;
  IF has_table_privilege('authenticated', 'public.sa_soundoff_corrections', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN problems := problems || 'authenticated holds a non-SELECT privilege on corrections'::text; END IF;
  IF NOT has_table_privilege('authenticated', 'public.sa_soundoff_corrections', 'SELECT') THEN problems := problems || 'authenticated lost SELECT on corrections'::text; END IF;
  IF NOT (has_table_privilege('service_role', 'public.sa_soundoff_corrections', 'SELECT') AND has_table_privilege('service_role', 'public.sa_soundoff_corrections', 'INSERT') AND has_table_privilege('service_role', 'public.sa_soundoff_corrections', 'UPDATE') AND has_table_privilege('service_role', 'public.sa_soundoff_corrections', 'DELETE')) THEN problems := problems || 'service_role lacks DML on corrections'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_sa_soundoffs_provenance_guard' AND tgrelid = 'public.sa_soundoffs'::regclass AND tgenabled = 'O') THEN
    problems := problems || 'provenance guard trigger missing or disabled'::text;
  END IF;
  IF has_function_privilege('authenticated', 'public.enforce_sa_soundoff_provenance()', 'EXECUTE')
  OR has_function_privilege('anon', 'public.enforce_sa_soundoff_provenance()', 'EXECUTE') THEN
    problems := problems || 'provenance guard function is executable by a session role'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoff_corrections_schema postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END SCHEMA
