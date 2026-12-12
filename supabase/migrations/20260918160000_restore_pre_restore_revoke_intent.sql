-- PROPOSAL ONLY. Fable review required before production application.
-- Evidence: docs/audits/2026-09-16-grant-drift/README.md and catalog.json.
-- Restore the still-current pre-restore intent, not every historical REVOKE:
-- five DAR revokes were intentionally reversed; seven function signatures and
-- two backup tables are absent. PR #1073's service-only views already hold.
-- No RLS policies, function bodies, owners, or service-role grants change.
-- The 24 function targets return trigger: their authenticated EXECUTE is ACL
-- residue, not an RPC data leak. Existing trigger execution does not require
-- the DML caller to retain EXECUTE; the local test exercises that distinction.
-- (Stamped 20260916160000 while the audit branch was open; bumped to 20260918160000
-- on rebase because main had since landed migrations through 20260918150000. The
-- version guard checks uniqueness and format only, not monotonicity, so a
-- back-dated file would have passed CI and then replayed AHEAD of five
-- migrations that shipped before it. None of those five touch these two views
-- or any of the 24 trigger functions, so the audit snapshot still holds.)

BEGIN;

REVOKE ALL ON TABLE public.v_overdue_movements,
  public.v_employee_effective_status FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.v_overdue_movements,
  public.v_employee_effective_status TO authenticated;

DO $trigger_acl$
DECLARE
  signature text;
  target oid;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'public.bump_last_accessibility()',
    'public.enforce_biometric_violation_supervisor_columns()',
    'public.enforce_super_admin_floor()',
    'public.generate_uir_ref()',
    'public.handle_new_user()',
    'public.log_employee_status_change()',
    'public.log_non_conforming_tag_audit()',
    'public.snapshot_detachment_shift()',
    'public.snapshot_dtr_confirmation()',
    'public.snapshot_guard_movement()',
    'public.snapshot_guard_soundoff_pre_update()',
    'public.snapshot_supervisor_profile()',
    'public.sync_sa_store_assignments_on_store_change()',
    'public.sync_sa_store_assignments_on_supervisor_change()',
    'public.tg_dsa_audit()',
    'public.trg_recompute_dtr_flags()',
    'public.upsert_dtr_from_dar()',
    'public.upsert_dtr_from_soundoff()',
    'public.revoke_account_on_employee_offboard()',
    'public.snapshot_ias_record()',
    'public.sync_latest_uniform_release()',
    'public.awol_cases_touch_updated_at()',
    'public.awol_notices_touch_updated_at()',
    'public.awol_sync_notice_sequence()'
  ] LOOP
    target := to_regprocedure(signature);
    -- Missing historical objects have no privilege to revoke. This also allows
    -- replay environments without production-only trigger definitions.
    IF target IS NULL THEN
      RAISE NOTICE 'Skipping absent trigger function %', signature;
      CONTINUE;
    END IF;
    IF (SELECT prorettype <> 'trigger'::regtype FROM pg_proc WHERE oid = target) THEN
      RAISE EXCEPTION 'Expected trigger return type: %; review current callers', signature;
    END IF;
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', target::regprocedure);
    IF has_function_privilege('anon', target, 'EXECUTE')
      OR has_function_privilege('authenticated', target, 'EXECUTE')
      OR NOT has_function_privilege('service_role', target, 'EXECUTE') THEN
      RAISE EXCEPTION 'Trigger ACL postcondition failed: %', signature;
    END IF;
  END LOOP;
END
$trigger_acl$;

DO $verify$
DECLARE
  relation_name text;
  target oid;
  privilege_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['v_overdue_movements', 'v_employee_effective_status'] LOOP
    target := to_regclass('public.' || relation_name);
    IF target IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_class WHERE oid = target AND relkind = 'v'
        AND reloptions @> ARRAY['security_invoker=true']
    ) THEN
      RAISE EXCEPTION 'Missing invoker view: %', relation_name;
    END IF;
    IF NOT has_table_privilege('authenticated', target, 'SELECT')
      OR NOT has_table_privilege('service_role', target, 'SELECT') THEN
      RAISE EXCEPTION 'Required SELECT missing: %', relation_name;
    END IF;
    FOREACH privilege_name IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] LOOP
      IF has_table_privilege('anon', target, privilege_name)
        OR (privilege_name <> 'SELECT' AND has_table_privilege('authenticated', target, privilege_name)) THEN
        RAISE EXCEPTION 'Unexpected effective % grant on %', privilege_name, relation_name;
      END IF;
    END LOOP;
    -- A table-level REVOKE does not erase pre-existing column grants.
    FOREACH privilege_name IN ARRAY ARRAY['INSERT','UPDATE','REFERENCES'] LOOP
      IF has_any_column_privilege('authenticated', target, privilege_name)
        OR has_any_column_privilege('anon', target, privilege_name) THEN
        RAISE EXCEPTION 'Unexpected column % grant on %', privilege_name, relation_name;
      END IF;
    END LOOP;
    IF has_any_column_privilege('anon', target, 'SELECT') THEN
      RAISE EXCEPTION 'Unexpected anon column SELECT on %', relation_name;
    END IF;
  END LOOP;
END
$verify$;
COMMIT;
