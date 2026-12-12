-- supabase/migrations/20261014140000_sa_soundoff_correction_requests.sql
--
-- SA payroll PR 4b: let a Security Assistant ASK for a sound-off correction.
-- PR 4a shipped sa_soundoff_corrections SELECT-only on purpose (owner answer to 4a
-- Question 1): a live INSERT policy with no UI would let an SA park a `requested`
-- row that blocks an admin's direct fix through the one-requested-per-sound-off
-- index. 4b brings the UI, so the policy ships now, together with its tests.
--
-- WHAT IT ADMITS: a clean `requested` row for the caller's OWN SA record and a
-- live sound-off of that same SA, written by the caller (requested_by = auth.uid()),
-- stamped now(), with every decision / apply / revert column NULL.
-- THE CAP (at most 10 waiting SA-filed requests per SA) is a BEFORE INSERT trigger,
-- NOT a policy conjunct: a count inside WITH CHECK runs on the statement snapshot,
-- which does not see in-flight inserts, so N concurrent POSTs would all pass. The
-- trigger takes the per-SA advisory lock (the SAME key submit_sa_payroll_dmc and the
-- 4a apply/revert RPCs take: hashtext('sa_payroll_sa:' || sa_id)) and counts after
-- it. It runs FIRST in its transaction (before any FK key-share lock), exactly like
-- the RPCs, so there is no lock-order cycle with them. Enforced for the
-- `authenticated` JWT role only (JWT-role pattern of 20260530010200): 4a's
-- service-role direct-fix insert is never capped. SECURITY INVOKER: the count reads
-- the SA's own rows through the SELECT policy; it writes nothing.
-- "SA-filed" for the cap = requested_by is one of the record's CURRENT logins (user_id + linked_user_ids): a request filed by a login later
-- unlinked stops counting while it still waits, and an admin who is also a login of the SA counts as SA-filed (harmless edge data).
-- WHAT IT DOES NOT ADMIT: UPDATE or DELETE (cancel / approve / reject are
-- service-role server actions after a gate). A forged target_snapshot is harmless:
-- the Approve action compares it with the live row before calling the RPC
-- (requestOutOfDate) and apply_sa_soundoff_correction re-checks it (`conflict`).
-- Additive: no existing row or writer changes. Safe to apply before the 4b code
-- (the code needs it; nothing breaks without the code).
--
-- DROP POLICY / DROP TRIGGER sit inside DO blocks: the Supabase MCP apply path refuses a
-- TOP-LEVEL DROP, and prod must run exactly this file (same as 20261010100000).
-- LOCKS: lock_timeout is set INSIDE each DO block (a top-level SET LOCAL is a no-op when the file is applied statement by
-- statement). Each block waits at most 3 s for its table lock; if it times out NOTHING of that block applied (one statement):
-- re-apply in a quiet minute, every statement is idempotent. The trigger uses CREATE OR REPLACE TRIGGER (no DROP, no ACCESS
-- EXCLUSIVE). Precedent: 20261012100100_notifications_insert_hardening.sql.

-- BEGIN REQUESTS
DO $pol$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  DROP POLICY IF EXISTS "sa_soundoff_corrections: sa requests own" ON public.sa_soundoff_corrections;
  CREATE POLICY "sa_soundoff_corrections: sa requests own" ON public.sa_soundoff_corrections
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT is_active_user())
      AND status = 'requested'
      AND requested_by = (SELECT auth.uid())
      AND requested_at = now()
      AND decided_by IS NULL AND decided_at IS NULL AND decision_note IS NULL
      AND before IS NULL AND after IS NULL AND created_soundoff_id IS NULL
      AND reverted_by IS NULL AND reverted_at IS NULL AND revert_reason IS NULL
      AND jsonb_typeof(target_snapshot) = 'object'
      AND sa_soundoff_corrections.sa_id IN (
        SELECT e.id FROM public.employees e
        WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      AND EXISTS (
        SELECT 1 FROM public.sa_soundoffs s
        WHERE s.id = sa_soundoff_corrections.soundoff_id
          AND s.sa_id = sa_soundoff_corrections.sa_id
          AND s.deleted_at IS NULL)
    );
END $pol$;

GRANT INSERT ON public.sa_soundoff_corrections TO authenticated;

CREATE OR REPLACE FUNCTION public.enforce_sa_correction_request_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_n    int;
BEGIN
  -- service_role / no-JWT callers (4a's direct fix, migrations) are never capped.
  IF v_role <> 'authenticated' OR NEW.status <> 'requested' THEN
    RETURN NEW;
  END IF;
  -- Only lock for a record the caller IS (an insert for anyone else is rejected by the
  -- policy right after this trigger; it must not be able to queue on another SA's lock).
  IF NOT EXISTS (SELECT 1 FROM public.employees e
                 WHERE e.id = NEW.sa_id
                   AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))) THEN
    RETURN NEW;
  END IF;
  -- SAME per-SA key as submit_sa_payroll_dmc / apply / revert (4a "Per-SA lock key").
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || NEW.sa_id::text));
  -- Count AFTER the lock (a fresh statement snapshot under READ COMMITTED sees every
  -- committed predecessor). SA-filed rows only: requested_by is one of the SA's logins.
  SELECT count(*) INTO v_n
  FROM public.sa_soundoff_corrections c
  WHERE c.sa_id = NEW.sa_id
    AND c.status = 'requested'
    AND c.requested_by IN (
      SELECT u FROM public.employees e, LATERAL unnest(array_append(e.linked_user_ids, e.user_id)) AS u
      WHERE e.id = NEW.sa_id AND u IS NOT NULL);
  IF v_n >= 10 THEN
    RAISE EXCEPTION 'sa_correction_cap' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_correction_request_cap() FROM PUBLIC, anon, authenticated;

DO $trg$ BEGIN   -- inside DO: it carries the lock_timeout
  PERFORM set_config('lock_timeout', '3s', true);
  CREATE OR REPLACE TRIGGER trg_sa_correction_request_cap
    BEFORE INSERT ON public.sa_soundoff_corrections
    FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_correction_request_cap();
END $trg$;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_extra text;
  v_cols text;
  v_pols int;
BEGIN
  -- Privileges from the ACL itself (pg_class.relacl + aclexplode, as scripts/lib/relation-grant-invariant.mjs does), not information_schema:
  -- its fixed verb list never shows PG17 MAINTAIN and it ignores column-level grants. authenticated may hold SELECT and INSERT and nothing else.
  SELECT string_agg(DISTINCT x.privilege_type, ', ') INTO v_extra
  FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
  WHERE c.oid = 'public.sa_soundoff_corrections'::regclass
    AND x.grantee = 'authenticated'::regrole::oid AND x.privilege_type NOT IN ('SELECT', 'INSERT');
  IF v_extra IS NOT NULL THEN problems := problems || format('authenticated holds extra verbs on corrections: %s', v_extra); END IF;
  IF NOT has_table_privilege('authenticated', 'public.sa_soundoff_corrections', 'SELECT') THEN problems := problems || 'authenticated lost SELECT on corrections'::text; END IF;
  IF NOT has_table_privilege('authenticated', 'public.sa_soundoff_corrections', 'INSERT') THEN problems := problems || 'authenticated lacks INSERT on corrections'::text; END IF;
  -- anon and PUBLIC (grantee 0) hold nothing at table level, and nobody but the table owner holds a column-level grant (a column ACL would sidestep the table-level verbs above).
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
             WHERE c.oid = 'public.sa_soundoff_corrections'::regclass AND x.grantee IN ('anon'::regrole::oid, 0)) THEN
    problems := problems || 'anon holds a privilege on corrections'::text;
  END IF;
  SELECT string_agg(DISTINCT t.attname || ' (' || x.privilege_type || ')', ', ') INTO v_cols
  FROM pg_attribute t, aclexplode(t.attacl) x
  WHERE t.attrelid = 'public.sa_soundoff_corrections'::regclass AND t.attnum > 0 AND NOT t.attisdropped AND t.attacl IS NOT NULL
    AND x.grantee IN ('authenticated'::regrole::oid, 'anon'::regrole::oid, 0);
  IF v_cols IS NOT NULL THEN problems := problems || format('column-level privileges on corrections: %s', v_cols); END IF;
  -- Exactly the two policies: the 4a read policy and this INSERT policy. A third policy (an UPDATE or a second INSERT one) would widen what a session can do.
  SELECT count(*) INTO v_pols FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections';
  IF v_pols <> 2 THEN problems := problems || format('expected exactly 2 policies on sa_soundoff_corrections, found %s', v_pols); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections'
                 AND policyname = 'sa_soundoff_corrections: read own or admin' AND cmd = 'SELECT' AND roles = '{authenticated}') THEN
    problems := problems || 'the SA read policy is missing or not scoped to authenticated'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections'
                 AND policyname = 'sa_soundoff_corrections: sa requests own' AND cmd = 'INSERT' AND roles = '{authenticated}') THEN
    problems := problems || 'the SA INSERT policy is missing or not scoped to authenticated'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_sa_correction_request_cap'
                 AND tgrelid = 'public.sa_soundoff_corrections'::regclass AND tgenabled = 'O') THEN
    problems := problems || 'cap trigger missing or disabled'::text;
  END IF;
  IF has_function_privilege('authenticated', 'public.enforce_sa_correction_request_cap()', 'EXECUTE')
  OR has_function_privilege('anon', 'public.enforce_sa_correction_request_cap()', 'EXECUTE') THEN
    problems := problems || 'cap trigger function is executable by a session role'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoff_correction_requests postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END REQUESTS
