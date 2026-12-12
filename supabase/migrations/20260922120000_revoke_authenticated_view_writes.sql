-- 20260922120000_revoke_authenticated_view_writes.sql
--
-- Take the write half of the ACL off 27 views in `public`, leaving SELECT.
--
-- WHY. #1176 found `v_overdue_movements` and `v_employee_effective_status`
-- carrying `authenticated=arwdDxtm` — SELECT plus INSERT/UPDATE/DELETE/TRUNCATE
-- — and repaired those two (20260918160000, on prod 2026-09-22). They were not
-- special. They were the two someone happened to look at: 27 more views are in
-- exactly the same state, and a from-zero replay reports the identical 27, so
-- this is residue of the pre-2026-09-07 default ACL reproducible from the
-- migration history, not a hand edit in the SQL editor.
--
-- Nothing in the app writes through any of them — every call site is a
-- `.select(...)` — and the view that started it says so itself:
-- 20260708120200's header reads "Writes still go to inspection_quadrants
-- (canonical); this is SELECT-only" and it granted SELECT alone. The extra
-- verbs were never intended by any migration.
--
-- SEVERITY. One of the 27, `detachment_areas`, is auto-updatable (mask 28), so
-- its writes really do reach `inspection_quadrants`; the other 26 are inert
-- (mask 0) and a write through them fails. `inspection_quadrants` separately
-- grants authenticated writes under a permissive policy, so even the updatable
-- one opens no capability that is not already open on the base table — this is
-- an unintended surface and a contradiction of declared intent, not a
-- privilege escalation. It is fixed because ACL residue nobody can account for
-- is how the next real one hides.
--
-- service_role is deliberately NOT revoked, matching 20260918160000.

BEGIN;

REVOKE ALL ON TABLE
  public.detachment_areas,
  public.sa_other_activities_with_prev,
  public.v_admin_inbox,
  public.v_biometric_site_freshness,
  public.v_deployment_stat_coverage,
  public.v_doc201_renewal_submissions,
  public.v_dtr_noncompliance_incidents,
  public.v_dtr_noncompliance_summary,
  public.v_duty_extensions_deviation,
  public.v_expiring_document_records,
  public.v_guard_experience_days,
  public.v_guard_movement_queue,
  public.v_guard_request_queue,
  public.v_inspection_deviations,
  public.v_misfiled_guards,
  public.v_notification_center,
  public.v_prior_code_orphans,
  public.v_rate_limit_hits_recent,
  public.v_sa_payroll_dmc_periods,
  public.v_sa_payroll_dmc_reviewers,
  public.v_sa_payroll_dmc_rows,
  public.v_sa_payroll_dmc_sas,
  public.v_training_required_complete,
  public.v_uir_deviations,
  public.v_uir_shortfall_daily,
  public.v_undertime_reports_deviation,
  public.v_unmanned_post_reviews_deviation  FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.detachment_areas,
  public.sa_other_activities_with_prev,
  public.v_admin_inbox,
  public.v_biometric_site_freshness,
  public.v_deployment_stat_coverage,
  public.v_doc201_renewal_submissions,
  public.v_dtr_noncompliance_incidents,
  public.v_dtr_noncompliance_summary,
  public.v_duty_extensions_deviation,
  public.v_expiring_document_records,
  public.v_guard_experience_days,
  public.v_guard_movement_queue,
  public.v_guard_request_queue,
  public.v_inspection_deviations,
  public.v_misfiled_guards,
  public.v_notification_center,
  public.v_prior_code_orphans,
  public.v_rate_limit_hits_recent,
  public.v_sa_payroll_dmc_periods,
  public.v_sa_payroll_dmc_reviewers,
  public.v_sa_payroll_dmc_rows,
  public.v_sa_payroll_dmc_sas,
  public.v_training_required_complete,
  public.v_uir_deviations,
  public.v_uir_shortfall_daily,
  public.v_undertime_reports_deviation,
  public.v_unmanned_post_reviews_deviation  TO authenticated;

-- Assert the END STATE over the WHOLE schema, not just the list above. A
-- list-scoped assertion can only confirm what the author already knew; this one
-- fails loudly if a 28th view is carrying the same residue anywhere in `public`
-- — which is the entire class this migration exists to close.
DO $verify$
DECLARE
  offender text;
BEGIN
  SELECT string_agg(format('%s (%s)', c.relname, a.privilege_type), ', ' ORDER BY c.relname)
    INTO offender
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE n.nspname = 'public'
    AND c.relkind IN ('v', 'm')
    AND pg_get_userbyid(a.grantee) IN ('anon', 'authenticated')
    AND a.privilege_type <> 'SELECT';

  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'view write residue remains after the revoke: %', offender;
  END IF;

  -- ...and the positive direction, because a REVOKE ALL that overshot would
  -- leave the app unable to READ these views and the check above would still
  -- pass — zero privileges satisfies "no privilege other than SELECT" perfectly.
  -- detachment_areas stands for the set: it is the one whose reader is a named,
  -- live call site (the DAR area picker), so losing its SELECT is a page that
  -- 500s rather than an abstraction.
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = 'public' AND c.relname = 'detachment_areas'
      AND pg_get_userbyid(a.grantee) = 'authenticated'
      AND a.privilege_type = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'detachment_areas lost its authenticated SELECT — the DAR area picker reads it';
  END IF;
END;
$verify$;

COMMIT;
