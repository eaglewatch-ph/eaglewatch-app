-- supabase/migrations/20270319100100_critical_incident_insert_role.sql
--
-- Aligns the INSERT rule of sa_critical_incidents with the app's filing rule (lib/critical-incidents/filing-role.ts): an
-- active SA or admin-tier account files. The policy gains that role condition; its three existing conditions (active
-- account, submitted_by = caller, sa_id = the caller's own / linked record, 20261019120000) are unchanged.
-- Every SA profile also carries 'supervisor', so the test is on 'sa' itself. Only new rows are checked.
--
-- Rollback: recreate the policy without the role condition (its form in 20261019120000).

DO $pol$ BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "sa_critical_incidents: sa insert" ON public.sa_critical_incidents;
  CREATE POLICY "sa_critical_incidents: sa insert" ON public.sa_critical_incidents
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT is_active_user())
      AND submitted_by = (SELECT auth.uid())
      AND sa_id IN (
        SELECT e.id FROM public.employees e
        WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      AND (
        (SELECT public.is_admin_tier())
        OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['sa'::text]
      )
    );
  COMMENT ON POLICY "sa_critical_incidents: sa insert" ON public.sa_critical_incidents IS
    'An active SA or admin-tier account files critical incidents for its OWN employee record only (primary or linked login). 20261019120000, 20270319100100.';
END $pol$;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_n      int;
  v_check  text;
BEGIN
  SELECT count(*) INTO v_n FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'sa_critical_incidents' AND cmd IN ('INSERT', 'ALL');
  IF v_n <> 1 THEN
    -- permissive policies OR together: a second INSERT / ALL policy would bypass the condition
    problems := problems || format('expected exactly one INSERT policy on sa_critical_incidents, found %s', v_n);
  END IF;

  SELECT p.with_check INTO v_check FROM pg_policies p
  WHERE p.schemaname = 'public' AND p.tablename = 'sa_critical_incidents' AND p.policyname = 'sa_critical_incidents: sa insert'
    AND p.cmd = 'INSERT' AND p.roles = '{authenticated}';
  IF v_check IS NULL THEN
    problems := problems || 'policy "sa_critical_incidents: sa insert" missing, not FOR INSERT, or not TO authenticated'::text;
  ELSE
    IF v_check NOT LIKE '%is_active_user%' THEN
      problems := problems || 'the policy no longer requires an active user'::text;
    END IF;
    IF v_check NOT LIKE '%submitted_by = ( SELECT auth.uid()%' THEN
      problems := problems || 'the policy no longer ties submitted_by to the caller'::text;
    END IF;
    IF v_check NOT LIKE '%sa_id IN ( SELECT e.id%FROM %employees e%WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))%' THEN
      problems := problems || 'the policy does not tie sa_id to the caller''s own / linked employee record'::text;
    END IF;
    IF v_check NOT LIKE '%AND (( SELECT %is_admin_tier() AS is_admin_tier) OR (( SELECT p.roles%FROM %profiles p%WHERE (p.id = ( SELECT auth.uid() AS uid))) @> ARRAY[''sa''::text]))%' THEN
      problems := problems || 'the policy does not require the admin tier or the sa role'::text;
    END IF;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'critical_incident_insert_role postcondition not met (% problem(s)): %', array_length(problems, 1), array_to_string(problems, '; ');
  END IF;
END $post$;
