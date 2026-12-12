-- supabase/migrations/20261014140300_sa_soundoffs_insert_own_sa.sql
--
-- SA payroll PR 4b, folded follow-up FU-9: an SA login must only be able to file sound-offs for its OWN record.
--
-- THE GAP. The INSERT policy "sa_soundoffs: sa insert" (003_reports_attendance.sql; the is_active_user() wrapper came with
-- 20260604142000) is `is_active_user() AND submitted_by = auth.uid()`. It ties the row to the CALLER but never ties sa_id to the
-- caller, so any signed-in SA could insert a Start / End / day-off into ANOTHER SA's record (observed by the 4b role smoke, row
-- 11c2). Those rows feed that SA's duty engine and payroll hours. The SELECT policy ("read own or admin", 20261002090000) and the
-- 4b request policy ("sa requests own") already express the tie; INSERT never got it.
--
-- THE FIX. Recreate the policy so WITH CHECK also requires sa_id to be an employee record the caller IS: its primary login
-- (employees.user_id) or one of its linked logins (employees.linked_user_ids). The expression is the one the SELECT policy
-- (20261002090000_sa_payroll_own_or_admin_rls.sql) and the M-1 policy "sa_soundoff_corrections: sa requests own"
-- (20261014140000) use, character for character:
--   sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
-- It is also exactly what submitSASoundoff resolves (lib/auth.ts findEmployeeIdForUser: primary, else a lone linked alias), so the
-- app's only user-client writer (app/dashboard/reports/securityassistant/soundoff/actions.ts, incl. its offline-replay handler) is
-- unchanged. employees SELECT admits every active user, so the subquery resolves under the caller's own session.
--
-- NO LEGITIMATE PATH BREAKS. Checked: the only INSERT policy on the table is this one, and the only INSERT into sa_soundoffs made with
-- a user session is submitSASoundoff (own record). Reviewers / admins never insert through a session: 4a's apply_sa_soundoff_correction
-- (the corrected End), merge, imports and the e2e seeds run as service_role / postgres, which bypass the policy (service_role has
-- BYPASSRLS, the RPCs are SECURITY DEFINER). An admin-tier login that is ALSO an SA files for their own record like any SA (the
-- policy has no admin arm and never had one). Prod, read-only, 2026-10-14: 3023 rows, 0 where the submitter is not the SA's own /
-- linked login, so the narrowing is data-safe (it only checks NEW rows; no existing row is touched).
--
-- KNOWN SHAPE (same as the SELECT policy): employees.linked_user_ids is not unique across employees, so a uuid listed on TWO employees'
-- records is admitted for BOTH on a direct API insert. The app (lib/auth.ts findEmployeeIdForUser) refuses that ambiguity (it files only for a
-- lone alias), so the hole is a direct-API one and no wider than what the SELECT policy already shows that login.
--
-- UPDATE / DELETE ("submitter or admin ...") are unchanged: they cannot move a row to another SA (sa_id is frozen by the 4a provenance
-- guard trg_sa_soundoffs_provenance_guard for every session role).
--
-- LOCKS: DROP/CREATE POLICY take ACCESS EXCLUSIVE on the hot sa_soundoffs for an instant. lock_timeout (3 s) is set INSIDE the DO
-- block (a top-level SET LOCAL is a no-op when the file is applied statement by statement) and DROP POLICY sits inside the DO
-- (the Supabase MCP apply path refuses a TOP-LEVEL DROP). The DO is one statement, so there is no window with no INSERT policy:
-- if the wait times out NOTHING applied, re-apply in a quiet minute; every statement is idempotent.
-- Precedent: 20261014140000_sa_soundoff_correction_requests.sql, 20261012100100_notifications_insert_hardening.sql.
-- Additive for every legitimate caller; safe to apply before or after the code (there is no code change).

-- BEGIN SA INSERT OWN
DO $pol$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  DROP POLICY IF EXISTS "sa_soundoffs: sa insert" ON public.sa_soundoffs;
  CREATE POLICY "sa_soundoffs: sa insert" ON public.sa_soundoffs
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT is_active_user())
      AND submitted_by = (SELECT auth.uid())
      AND sa_id IN (
        SELECT e.id FROM public.employees e
        WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    );
  COMMENT ON POLICY "sa_soundoffs: sa insert" ON public.sa_soundoffs IS
    'An active SA files sound-offs for its OWN employee record only (primary or linked login). FU-9, 20261014140300.';
END $pol$;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_n      int;
  v_check  text;
BEGIN
  SELECT count(*) INTO v_n FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND cmd IN ('INSERT', 'ALL');
  IF v_n <> 1 THEN
    -- permissive policies OR together: a second INSERT / ALL policy would silently re-open the hole
    problems := problems || format('expected exactly one INSERT policy on sa_soundoffs, found %s', v_n);
  END IF;
  SELECT p.with_check INTO v_check FROM pg_policies p
  WHERE p.schemaname = 'public' AND p.tablename = 'sa_soundoffs' AND p.policyname = 'sa_soundoffs: sa insert'
    AND p.cmd = 'INSERT' AND p.roles = '{authenticated}';
  IF v_check IS NULL THEN
    problems := problems || 'policy "sa_soundoffs: sa insert" missing, not FOR INSERT, or not TO authenticated'::text;
  ELSE
    IF v_check NOT LIKE '%submitted_by = %' THEN
      problems := problems || 'the INSERT policy no longer ties submitted_by to the caller'::text;
    END IF;
    IF v_check NOT LIKE '%linked_user_ids%' OR v_check NOT LIKE '%sa_id%' OR v_check NOT LIKE '%employees%' THEN
      problems := problems || 'the INSERT policy does not tie sa_id to the caller''s own / linked employee record'::text;
    END IF;
    -- The fragments below match pg_policies.with_check's NORMALISED text (docs/rls/policies.snapshot.json): is_active_user() stays a
    -- call, the primary-login arm reads "e.user_id = ( SELECT auth.uid() AS uid)", the alias arm "( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)".
    IF v_check NOT LIKE '%is_active_user%' THEN
      problems := problems || 'the INSERT policy no longer requires an active user'::text;
    END IF;
    IF v_check NOT LIKE '%user_id = %' THEN
      problems := problems || 'the INSERT policy no longer admits the SA''s primary login (employees.user_id)'::text;
    END IF;
    IF v_check NOT LIKE '%auth.uid()%= ANY (%linked_user_ids)%' THEN
      problems := problems || 'the INSERT policy no longer admits a linked login (auth.uid() = ANY (linked_user_ids))'::text;
    END IF;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoffs_insert_own_sa postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END SA INSERT OWN
