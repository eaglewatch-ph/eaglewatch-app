-- DAR coverage writes: admin tier only (#2697). A coverage row grants read scope over a detachment's guard documents (20270117120500), and the only
-- writer (the admin coverage actions: requireAdmin + requireSectionEdit('clients')) is admin. dar_cov_write / dar_cov_update therefore admit the admin tier
-- with the Clients edit permission (master_sheet_can_edit()) only: a linked supervisor could name ANY covering employee. dar_cov_read is unchanged.
-- (Before: any detachment link through every user_id / linked_user_ids match.)
-- WHY ITS OWN FILE: 20270117120500 refuses to apply while an open coverage row exists, and a refusal rolls back everything in its transaction. With this
-- lockdown committed first (the prod auto-apply runs files in filename order, one transaction each), an admin's revoke cannot be undone by a legacy
-- writer between the refusal and the retry.
-- BACKOUT: restore the previous policy text from docs/rls/policies.snapshot.json at the parent commit (20260527010200 / 20260529010400).
-- Proof: supabase/tests/doc_register_read_scope.test.sql.

DO $unit$
DECLARE
  v_problems text[] := '{}';
  v_pred     text;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "dar_cov_write" ON public."dar_supervisor_coverage";
  EXECUTE 'CREATE POLICY "dar_cov_write" ON public."dar_supervisor_coverage" AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK ('
    || '(SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit()))';
  DROP POLICY IF EXISTS "dar_cov_update" ON public."dar_supervisor_coverage";
  EXECUTE 'CREATE POLICY "dar_cov_update" ON public."dar_supervisor_coverage" AS PERMISSIVE FOR UPDATE TO authenticated USING ('
    || '(SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit()))';

  SELECT with_check INTO v_pred FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND policyname = 'dar_cov_write' AND cmd = 'INSERT';
  IF v_pred IS NULL OR v_pred ~ 'detachment_supervisors' OR v_pred !~ 'is_admin_tier\(\)' OR v_pred !~ 'master_sheet_can_edit' THEN v_problems := v_problems || 'dar_cov_write'::text; END IF;
  SELECT qual INTO v_pred FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND policyname = 'dar_cov_update' AND cmd = 'UPDATE';
  IF v_pred IS NULL OR v_pred ~ 'detachment_supervisors' OR v_pred !~ 'is_admin_tier\(\)' OR v_pred !~ 'master_sheet_can_edit' THEN v_problems := v_problems || 'dar_cov_update'::text; END IF;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'dar coverage admin-only writes: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
