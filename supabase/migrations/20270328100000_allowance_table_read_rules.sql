-- Read rules of five supervisor allowance, promotion and training tables.
--
--   detachment_supervisor_allowance   the admin tier; a supervisor reads their own rows (is_my_employee)
--   supervisor_profiles               the admin tier
--   promotion_order_signatories       the admin tier
--   employee_classification_changes   the admin tier
--   employee_training_entries         the admin tier
--
-- Every rule also requires an active account. Each read rule names the admin tier itself, so it does not depend on the FOR ALL write
-- policies on the same tables.
-- public.detachment_supervisors is deliberately unchanged: guard, SA and supervisor pages read it for site assignments.
-- Write policies and grants unchanged; no data change. Policy names are kept.
-- LOCKS: ALTER POLICY takes a brief ACCESS EXCLUSIVE on each table: caps 2 s lock / 20 s transaction.
-- BACKOUT: restore the five USING clauses from docs/rls/policies.snapshot.json at the parent commit.
-- Proof: supabase/tests/rls_allowance_table_reads.test.sql.

-- BEGIN UNIT
DO $unit$
DECLARE
  v_problems text[] := '{}';
  v_rule     record;
  v_qual     text;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  ALTER POLICY "dsa: authenticated read" ON public.detachment_supervisor_allowance
    USING ((SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR public.is_my_employee(employee_id)));

  ALTER POLICY "supervisor_profiles: authenticated read" ON public.supervisor_profiles
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "po_signatories: authenticated read" ON public.promotion_order_signatories
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY ecc_read ON public.employee_classification_changes
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "employee_training_entries: authenticated read" ON public.employee_training_entries
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  -- postconditions, accumulated and raised once
  FOR v_rule IN
    SELECT *
      FROM (VALUES
        ('detachment_supervisor_allowance', 'dsa: authenticated read', true),
        ('supervisor_profiles', 'supervisor_profiles: authenticated read', false),
        ('promotion_order_signatories', 'po_signatories: authenticated read', false),
        ('employee_classification_changes', 'ecc_read', false),
        ('employee_training_entries', 'employee_training_entries: authenticated read', false)
      ) AS t(tbl, pol, own_rows)
  LOOP
    SELECT p.qual INTO v_qual FROM pg_policies p
     WHERE p.schemaname = 'public' AND p.tablename = v_rule.tbl AND p.policyname = v_rule.pol
       AND p.cmd = 'SELECT' AND p.roles = ARRAY['authenticated']::name[];
    IF v_qual IS NULL OR position('is_active_user()' IN v_qual) = 0 OR position('is_admin_tier()' IN v_qual) = 0 THEN
      v_problems := v_problems || format('%s: read rule must name is_active_user() and is_admin_tier()', v_rule.tbl);
    END IF;
    IF v_rule.own_rows AND (v_qual IS NULL OR position('is_my_employee(employee_id)' IN v_qual) = 0) THEN
      v_problems := v_problems || format('%s: read rule must name is_my_employee(employee_id)', v_rule.tbl);
    END IF;
  END LOOP;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'allowance table read rules: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
-- END UNIT
