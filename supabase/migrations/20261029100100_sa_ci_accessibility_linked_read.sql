-- M2 (SA payroll follow-ups): linked logins read their SA's critical incidents and accessibility reports.
-- WHY. A second login of an SA (employees.linked_user_ids) already files into the SA's record (FU-9/FU-10 INSERT policies) and reads the SA's
-- sound-offs and inspections (20261002090000), but the SELECT policies of sa_critical_incidents and sa_accessibility_reports only knew
-- submitted_by / assigned_to / elevated roles: a linked login filed a report and could not see it.
-- WHAT. Each SELECT policy gains `sa_id IN (employees of the caller, user_id OR linked_user_ids)` under (SELECT is_active_user()) (the arm of
-- sa_inspections_sp, 20261002090000:72-82). All existing arms stay. The literal-'admin' arm is spelled (SELECT public.is_admin_tier()), which
-- is the same set today (profiles_elevated_implies_admin: every tier member also holds 'admin'); this removes both policies from
-- docs/rls/admin-tier-baseline.json. Widens reads only; the old app is unaffected, so this goes to prod BEFORE merge, on the owner's go.
-- The sa_id column of both tables references employees(id) (010_unified_employees.sql:226-233).
--
-- DROP POLICY sits inside DO blocks: the Supabase MCP apply path refuses a TOP-LEVEL DROP, and prod must run exactly this file (same as
-- 20261014140000_sa_soundoff_correction_requests.sql). lock_timeout is set INSIDE each block (a top-level SET LOCAL is a no-op when the file is
-- applied statement by statement): a block waits at most 3 s for its table lock; if it times out NOTHING of that block applied (the DROP and the
-- CREATE are one statement), so a policy is never missing. Re-apply in a quiet minute: every statement is idempotent. apply_migration runs the file as ONE transaction (locks from the first block
-- are held until commit), so the final DO $post$ failing rolls back BOTH swaps; under a statement-by-statement runner it could only report a half-applied
-- state, and re-applying fixes it.
-- BEGIN LINKED READ
DO $pol_ci$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  DROP POLICY IF EXISTS "sa_critical_incidents: read own or higher" ON public.sa_critical_incidents;
  CREATE POLICY "sa_critical_incidents: read own or higher" ON public.sa_critical_incidents
    AS PERMISSIVE FOR SELECT TO authenticated
    USING (
      (SELECT public.is_active_user())
      AND (
        submitted_by = (SELECT auth.uid())
        OR assigned_to = (SELECT auth.uid())
        OR (SELECT public.is_admin_tier())
        OR sa_id IN (SELECT e.id FROM public.employees e
                     WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
        OR (
          shared_audience IS NOT NULL
          AND deleted_at IS NULL
          AND (
            (shared_audience IN ('admins_sa', 'admins_sa_supervisors')
              AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['sa'::text])
            OR (shared_audience = 'admins_sa_supervisors'
              AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['supervisor'::text])
          )
        )
        OR (detachment_id IS NOT NULL
            AND deleted_at IS NULL
            AND detachment_id = ANY ((SELECT public.ci_viewer_detachment_ids())::uuid[]))
      )
    );
END $pol_ci$;

DO $pol_acc$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  DROP POLICY IF EXISTS "accessibility: read own or higher" ON public.sa_accessibility_reports;
  CREATE POLICY "accessibility: read own or higher" ON public.sa_accessibility_reports
    AS PERMISSIVE FOR SELECT TO authenticated
    USING (
      (SELECT is_active_user())
      AND (
        submitted_by = (SELECT auth.uid())
        OR sa_id IN (SELECT e.id FROM public.employees e
                     WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
        OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['supervisor'::text]
        OR (SELECT public.is_admin_tier())
      )
    );
END $pol_acc$;

DO $post$
DECLARE
  v_ci  text;
  v_acc text;
BEGIN
  SELECT pg_get_expr(p.polqual, p.polrelid) INTO v_ci FROM pg_policy p
   WHERE p.polrelid = 'public.sa_critical_incidents'::regclass AND p.polname = 'sa_critical_incidents: read own or higher' AND p.polcmd = 'r';
  SELECT pg_get_expr(p.polqual, p.polrelid) INTO v_acc FROM pg_policy p
   WHERE p.polrelid = 'public.sa_accessibility_reports'::regclass AND p.polname = 'accessibility: read own or higher' AND p.polcmd = 'r';
  -- Structural tripwire over the deparsed text (NOT a behavioural proof; scripts/sql-arms/20261029100100-... evaluates the policies as real roles).
  -- '\mfalse\M' (whole word) catches an arm neutered with a literal false; no legitimate part of either policy contains the word.
  IF v_ci IS NULL OR v_ci NOT LIKE '%linked_user_ids%' OR v_ci NOT LIKE '%is_admin_tier%' OR v_ci NOT LIKE '%shared_audience%'
     OR v_ci NOT LIKE '%ci_viewer_detachment_ids%' OR v_ci NOT LIKE '%assigned_to%' OR v_ci LIKE '%''admin''%' OR v_ci ~ '\mfalse\M' THEN
    RAISE EXCEPTION '20261029100100: sa_critical_incidents SELECT policy is not in the expected shape: %', coalesce(v_ci, '(missing)');
  END IF;
  IF v_acc IS NULL OR v_acc NOT LIKE '%linked_user_ids%' OR v_acc NOT LIKE '%is_admin_tier%' OR v_acc NOT LIKE '%submitted_by%'
     OR v_acc LIKE '%''admin''%' OR v_acc ~ '\mfalse\M' THEN
    RAISE EXCEPTION '20261029100100: sa_accessibility_reports SELECT policy is not in the expected shape: %', coalesce(v_acc, '(missing)');
  END IF;
  IF (SELECT count(*) FROM pg_policy WHERE polrelid IN ('public.sa_critical_incidents'::regclass, 'public.sa_accessibility_reports'::regclass) AND polcmd = 'r') <> 2 THEN
    RAISE EXCEPTION '20261029100100: expected exactly one SELECT policy on each table';
  END IF;
END $post$;
-- END LINKED READ
