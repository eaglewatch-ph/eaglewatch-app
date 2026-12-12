-- The 176-table `anon` revoke sweep — FINDING 2 of the relation-grant invariant,
-- and the last one it reports. Fifth companion to 20260907140000 (pg_default_acl
-- Phase 3), after 20260908010000 / 20260908040000 / 20260909000000 and the RLS
-- capture in 20260910000000.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS CLOSES
-- ---------------------------------------------------------------------------
-- `npm run verify:relation-grants` (scripts/check-relation-grants.mjs) states one
-- invariant against the live catalog:
--
--     a relation whose RLS admits no session-role rows, or a sequence (RLS cannot
--     gate one at all), must not carry an anon/authenticated grant.
--
-- On 2026-09-10 it reported exactly 176 findings, every one of them
-- `deny-all-table-granted / anon`, and the SAME 176 on production and on a
-- from-zero `supabase db reset` — the agreement 20260910000000 bought. They were
-- parked in scripts/lib/relation-grant-baseline.mjs as GROUP A because closing
-- them is a bulk REVOKE that genuinely changes production, not a drive-by.
--
-- This migration is that REVOKE. After it the invariant reports ZERO findings on
-- both states, the baseline file is deleted, and the guard has no allowlist left:
-- any future finding is red on the day it lands.
--
-- ---------------------------------------------------------------------------
-- WHY THESE 176 AND NOT SOME OTHER SET — the list is DERIVED, not curated
-- ---------------------------------------------------------------------------
-- The list below is `scripts/lib/relation-grant-baseline.mjs`'s GROUP A verbatim,
-- and that file was regenerated with `--print-baseline` from a real from-zero
-- replay. Three independent derivations agree exactly, name for name:
--
--   * production's live catalog (project rpsofnajoxtapqclvfyp)   -> 176
--   * `supabase db reset` from zero, then the same query          -> 176
--   * the checked-in baseline this PR deletes                     -> 176
--
-- Set difference in both directions is empty on both pairings. All 176 hold the
-- identical pre-2026-09-07 default-ACL bundle:
--   DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE.
-- No migration ever issued any of it; the default privileges did, which is why
-- two repo-intent sweeps could not see this class at all.
--
-- ---------------------------------------------------------------------------
-- WHY IT IS SAFE — measured on production, 2026-09-10, read-only
-- ---------------------------------------------------------------------------
-- Membership of this class already MEANS "no permissive policy on this table
-- admits anon", so every anon SELECT here returns zero rows and every anon write
-- is refused by RLS today. The revoke changes a silent empty result into an
-- explicit 42501; it cannot take a row away from anybody, because there was never
-- a row to take. What it does remove is the pair RLS does NOT gate — TRUNCATE and
-- REFERENCES — and the standing invitation for the next policy with an arm true
-- for anon to turn the grant into the leak it currently only resembles.
--
-- Four ways anon could have reached these tables were checked, not assumed:
--
--   1. DIRECT, through PostgREST as the publishable key with no session. No
--      unauthenticated route in this repo reads or writes any of the 176 with an
--      anon-role client (see the PR body for the route-by-route walk). Every path
--      in middleware.ts's own no-auth allowlist — the four share-token readers,
--      /client-portal/dmc/[token], /notifications/unsubscribe, /api/public/*,
--      /api/cron/* and /api/webhooks/resend — reads through createAdminClient(),
--      i.e. service_role.
--
--      🔑 THE ONE PATH THIS REPO CANNOT SEE is the marketing site (eaglewatch.ph),
--      which is a separate codebase and writes the public lead forms. It is
--      settled from the catalog instead of from code: `website_inquiries` and
--      `website_applications` have NO INSERT-capable policy at all (only
--      `*_admin_select` and `*_admin_update`), so RLS refuses an insert from any
--      session role — yet rows keep arriving (website_applications' newest is
--      2026-09-05). A writer that works against a table no session role may
--      insert into is service_role, which bypasses RLS and holds its own grant.
--      So the anon grant on those two is not what makes that form work.
--   2. THROUGH A VIEW. A `security_invoker` view checks the CALLER's privilege on
--      the base table, so an anon-granted view over one of these would break.
--      There are 39 views/matviews in `public` and anon holds privileges on NONE
--      of them (0 acl entries; control: `authenticated` holds 234). Nothing to
--      break.
--   3. THROUGH A FUNCTION. A SECURITY DEFINER function runs as its owner and
--      never consults this grant. A SECURITY INVOKER one does — but an invoker
--      RPC called as anon reads the same zero rows today, so its result set does
--      not change; only its failure mode does, from an empty answer to 42501. No
--      unauthenticated route in this repo calls one.
--   4. THROUGH A COLUMN GRANT OR A GRANT TO PUBLIC — the two shapes a REVOKE
--      naming `anon` can leave behind. Measured on a replayed stack rather than
--      assumed: `REVOKE ALL PRIVILEGES ON TABLE t FROM anon` DOES clear anon's
--      own column-level grants, and does NOT clear a grant made to PUBLIC, which
--      reaches anon just the same. Neither exists today — anon holds ZERO
--      column-level privileges anywhere in `public` (control: `authenticated`
--      holds 35, all on `employees`, which is not in this list), and no relation
--      in `public` carries a PUBLIC grant. The postcondition reads
--      `pg_attribute.attacl` and treats grantee 0 as anon regardless, so neither
--      shape can hide from it if one appears.
--
-- ---------------------------------------------------------------------------
-- 🚨 WHAT THIS MIGRATION MUST NOT TOUCH
-- ---------------------------------------------------------------------------
-- `authenticated` and `service_role` are not named anywhere in the REVOKE, and
-- both are asserted afterwards on all 176. In particular this is NOT a "revoke
-- everything from every session role" sweep, and it deliberately keeps:
--
--   * `authenticated` USAGE, SELECT on SEQUENCE public.biometric_scans_id_seq —
--     the one deliberate exception in scripts/lib/relation-grant-invariant.mjs.
--     The CrossChex import inserts through the caller's own session into a table
--     whose id is `serial`, which Postgres permission-checks; losing it breaks
--     the import with 42501 (see 20260909000000). It is a SEQUENCE and not in
--     GROUP A, so nothing here should reach it — but a sweep of this shape is
--     exactly what would, so the postcondition asserts it in BOTH directions
--     (still held; still narrow — no UPDATE, which on a sequence is setval).
--   * every `authenticated` table grant, which is what the whole app runs on.
--
-- ---------------------------------------------------------------------------
-- LEFT OPEN ON PURPOSE — the eight the invariant excuses
-- ---------------------------------------------------------------------------
-- Production has 184 tables carrying an anon grant, not 176. The other eight
-- (detachment_shift_audit, detachment_shift_change_requests, employee_offenses,
-- guard_movement_reports, ias_records, notification_settings,
-- sa_inspections_planet_sports_det, sa_inspections_planet_sports_sp) each have at
-- least one PERMISSIVE policy written with no `TO` clause, i.e. `TO PUBLIC`, so
-- anon IS named by a policy and the invariant is satisfied by construction. Every
-- one of those predicates is `auth.uid()`- or `is_active_user()`-based (one is
-- literally `USING false`), so anon still matches nothing — but the guard cannot
-- report them, and they keep the same ungated TRUNCATE. They are a separate,
-- separately-reviewed change; this file deliberately does not touch them, and the
-- PR body carries the evidence so the next reader does not have to re-derive it.
--
-- ---------------------------------------------------------------------------
-- REHEARSED ON PRODUCTION, 2026-09-10, INSIDE A TRANSACTION THAT ROLLED BACK
-- ---------------------------------------------------------------------------
-- Every postcondition below was run against the live production catalog with the
-- REVOKEs applied and the transaction aborted by a deliberate RAISE, so nothing
-- was changed (re-checked afterwards: 1,472 anon table-ACL entries across 184
-- tables, exactly as before). It passed, and the arithmetic is the interesting
-- part: anon's table-ACL entries went 1,472 -> 64. The 1,408 removed are
-- 176 x 8, i.e. every one of the 176 held the complete bundle and lost all of
-- it; the 64 left are 8 x 8, the eight PUBLIC-policy tables described above,
-- which this file deliberately does not touch. A from-zero replay agrees from
-- the other side: session-granted pairs 374 -> 198.
--
-- ---------------------------------------------------------------------------
-- BLAST RADIUS AND ROLLBACK
-- ---------------------------------------------------------------------------
-- GRANT/REVOKE updates the pg_class ACL and invalidates the relcache; it does not
-- take an ACCESS EXCLUSIVE lock on the table or rewrite anything, so this is not
-- a locking event on 176 live tables. The whole file is one transaction: if any
-- postcondition fails, nothing is revoked. To roll back by hand, re-grant the
-- bundle named above — but a rollback is a decision to re-open the class, not a
-- repair, and the guard will report all 176 again the moment it is done.
--
-- Applied from zero this is real work (the default ACL granted every one of these
-- on the way past). Applied to a born-closed stack — post-2026-09-07 for new
-- objects, and every Supabase project after 2026-10-30 — every REVOKE is a no-op
-- and the postcondition still passes. Both states are arms in
-- scripts/sql-arms/20260910100000-anon-revoke-sweep.mjs.

BEGIN;

-- The 176. Derived, not curated: this is GROUP A of
-- scripts/lib/relation-grant-baseline.mjs (deleted by this PR) name for name,
-- and that file agreed exactly with production and with a from-zero replay.
REVOKE ALL PRIVILEGES ON TABLE
  public.accessibility_reports,
  public.admin_impersonations,
  public.admin_notification_reads,
  public.admin_notifications,
  public.admin_section_restrictions,
  public.allowance_tiers,
  public.app_settings,
  public.audit_log,
  public.augmentation_reports,
  public.awol_batches,
  public.awol_cases,
  public.awol_notice_remails,
  public.awol_notices,
  public.back_to_duty_requests,
  public.beyond_12_hours,
  public.billing_batches,
  public.biometric_import_batches,
  public.biometric_scan_events,
  public.biometric_scans,
  public.biometric_unmapped_scans,
  public.biometric_violations,
  public.branch_guard_slots,
  public.client_exam_defs,
  public.client_exam_periods,
  public.client_exam_scores,
  public.clients,
  public.dar_entries,
  public.dar_escalations,
  public.dar_handover_notes,
  public.dar_relief_coverage,
  public.dar_status_codes,
  public.dar_supervisor_coverage,
  public.dar_templates,
  public.dashboard_user_prefs,
  public.ddo_bulk_runs,
  public.ddo_regen_requests,
  public.demand_snapshots,
  public.deployment_soundoffs,
  public.deployment_stat_daily,
  public.detachment_coverage_health,
  public.detachment_ddos,
  public.detachment_posts,
  public.detachment_roster_snapshots,
  public.detachment_supervisor_allowance,
  public.detachment_supervisor_allowance_audit,
  public.detachment_supervisors,
  public.detachments,
  public.deviation_actions,
  public.disciplinary_records,
  public.discipline_case_nudges,
  public.dmc_added_guards,
  public.dmc_documents,
  public.dmc_line_items,
  public.doc201_detachment_targets,
  public.doc201_import_batches,
  public.doc201_renewal_submissions,
  public.document_types,
  public.dtr_confirmation_audit,
  public.dtr_entries,
  public.duty_extensions,
  public.email_delivery_events,
  public.email_send_log,
  public.employee_addresses,
  public.employee_appraisals,
  public.employee_background_investigations,
  public.employee_classification_changes,
  public.employee_contacts,
  public.employee_dependents,
  public.employee_document_events,
  public.employee_document_records,
  public.employee_document_records_audit,
  public.employee_employment_episodes,
  public.employee_memorandums,
  public.employee_prior_employment,
  public.employee_training_entries,
  public.employee_work_experience,
  public.employees_name_audit,
  public.employees_status_audit,
  public.exit_start_backfills,
  public.experience_milestone_awards,
  public.guard_fatigue_alerts,
  public.guard_movement_audit,
  public.guard_movement_transition_audit,
  public.guard_page_views,
  public.guard_request_access_log,
  public.guard_request_audit,
  public.guard_request_coguard_votes,
  public.guard_request_comments,
  public.guard_requests,
  public.guard_slot_history,
  public.guard_soundoff_audit,
  public.guard_soundoffs,
  public.guard_uirs,
  public.holidays,
  public.ias_records_audit,
  public.idof_entries,
  public.idof_import_aliases,
  public.idof_import_runs,
  public.inspection_answers,
  public.inspection_assignments,
  public.inspection_configs,
  public.inspection_findings,
  public.inspection_quadrant_posts,
  public.inspection_quadrants,
  public.inspection_questions,
  public.inspection_round_windows,
  public.inspection_submissions,
  public.inspection_template_versions,
  public.inspection_templates,
  public.kpi_daily_snapshots,
  public.leave_3rd_day_status,
  public.leave_applications,
  public.manhour_documents,
  public.manhour_period_totals,
  public.mcdo_detachment_recon,
  public.mcdo_shift_snapshots,
  public.mcdo_store_imports,
  public.mcdo_stores,
  public.non_conforming_tag_audits,
  public.non_conforming_tag_labels,
  public.non_conforming_tags,
  public.notification_registry,
  public.notifications,
  public.overdue_supervisor_nudges,
  public.owner_announcements,
  public.payroll_batches,
  public.payroll_periods,
  public.placement_matches,
  public.prior_stint_backfill_skips,
  public.profiles,
  public.promotion_order_signatories,
  public.roster_drafts,
  public.sa_accessibility_reports,
  public.sa_coverup_reviews,
  public.sa_critical_incidents,
  public.sa_inspections_det,
  public.sa_inspections_sp,
  public.sa_other_activities,
  public.sa_payroll_cell_overrides,
  public.sa_payroll_dmcs,
  public.sa_soundoffs,
  public.sa_store_assignments,
  public.saved_views,
  public.screening_criteria,
  public.storage_cleanup_log,
  public.store_types,
  public.stores,
  public.supervisor_notifications,
  public.supervisor_profile_audit,
  public.supervisor_profiles,
  public.temp_out_guards,
  public.training_acknowledgements,
  public.training_cadence_overrides,
  public.training_curricula,
  public.training_curriculum_assignments,
  public.training_enrollments,
  public.training_exam_attempts,
  public.training_exam_questions,
  public.training_exams,
  public.training_invites,
  public.training_kiosk_sessions,
  public.training_lesson_progress,
  public.training_lessons,
  public.training_module_completions,
  public.training_modules,
  public.training_recert_compliance_snapshots,
  public.travel_grade_snapshots,
  public.travel_route_cache,
  public.undertime_reports,
  public.uniform_releases,
  public.unmanned_post_reviews,
  public.user_notification_preferences,
  public.user_preferences,
  public.website_applications,
  public.website_inquiries,
  public.website_leads_trash
FROM anon;

DO $verify$
DECLARE
  swept          text[] := ARRAY[
    'accessibility_reports', 'admin_impersonations', 'admin_notification_reads',
    'admin_notifications', 'admin_section_restrictions', 'allowance_tiers', 'app_settings',
    'audit_log', 'augmentation_reports', 'awol_batches', 'awol_cases', 'awol_notice_remails',
    'awol_notices', 'back_to_duty_requests', 'beyond_12_hours', 'billing_batches',
    'biometric_import_batches', 'biometric_scan_events', 'biometric_scans',
    'biometric_unmapped_scans', 'biometric_violations', 'branch_guard_slots', 'client_exam_defs',
    'client_exam_periods', 'client_exam_scores', 'clients', 'dar_entries', 'dar_escalations',
    'dar_handover_notes', 'dar_relief_coverage', 'dar_status_codes', 'dar_supervisor_coverage',
    'dar_templates', 'dashboard_user_prefs', 'ddo_bulk_runs', 'ddo_regen_requests',
    'demand_snapshots', 'deployment_soundoffs', 'deployment_stat_daily',
    'detachment_coverage_health', 'detachment_ddos', 'detachment_posts',
    'detachment_roster_snapshots', 'detachment_supervisor_allowance',
    'detachment_supervisor_allowance_audit', 'detachment_supervisors', 'detachments',
    'deviation_actions', 'disciplinary_records', 'discipline_case_nudges', 'dmc_added_guards',
    'dmc_documents', 'dmc_line_items', 'doc201_detachment_targets', 'doc201_import_batches',
    'doc201_renewal_submissions', 'document_types', 'dtr_confirmation_audit', 'dtr_entries',
    'duty_extensions', 'email_delivery_events', 'email_send_log', 'employee_addresses',
    'employee_appraisals', 'employee_background_investigations',
    'employee_classification_changes', 'employee_contacts', 'employee_dependents',
    'employee_document_events', 'employee_document_records', 'employee_document_records_audit',
    'employee_employment_episodes', 'employee_memorandums', 'employee_prior_employment',
    'employee_training_entries', 'employee_work_experience', 'employees_name_audit',
    'employees_status_audit', 'exit_start_backfills', 'experience_milestone_awards',
    'guard_fatigue_alerts', 'guard_movement_audit', 'guard_movement_transition_audit',
    'guard_page_views', 'guard_request_access_log', 'guard_request_audit',
    'guard_request_coguard_votes', 'guard_request_comments', 'guard_requests',
    'guard_slot_history', 'guard_soundoff_audit', 'guard_soundoffs', 'guard_uirs', 'holidays',
    'ias_records_audit', 'idof_entries', 'idof_import_aliases', 'idof_import_runs',
    'inspection_answers', 'inspection_assignments', 'inspection_configs', 'inspection_findings',
    'inspection_quadrant_posts', 'inspection_quadrants', 'inspection_questions',
    'inspection_round_windows', 'inspection_submissions', 'inspection_template_versions',
    'inspection_templates', 'kpi_daily_snapshots', 'leave_3rd_day_status', 'leave_applications',
    'manhour_documents', 'manhour_period_totals', 'mcdo_detachment_recon',
    'mcdo_shift_snapshots', 'mcdo_store_imports', 'mcdo_stores', 'non_conforming_tag_audits',
    'non_conforming_tag_labels', 'non_conforming_tags', 'notification_registry', 'notifications',
    'overdue_supervisor_nudges', 'owner_announcements', 'payroll_batches', 'payroll_periods',
    'placement_matches', 'prior_stint_backfill_skips', 'profiles', 'promotion_order_signatories',
    'roster_drafts', 'sa_accessibility_reports', 'sa_coverup_reviews', 'sa_critical_incidents',
    'sa_inspections_det', 'sa_inspections_sp', 'sa_other_activities',
    'sa_payroll_cell_overrides', 'sa_payroll_dmcs', 'sa_soundoffs', 'sa_store_assignments',
    'saved_views', 'screening_criteria', 'storage_cleanup_log', 'store_types', 'stores',
    'supervisor_notifications', 'supervisor_profile_audit', 'supervisor_profiles',
    'temp_out_guards', 'training_acknowledgements', 'training_cadence_overrides',
    'training_curricula', 'training_curriculum_assignments', 'training_enrollments',
    'training_exam_attempts', 'training_exam_questions', 'training_exams', 'training_invites',
    'training_kiosk_sessions', 'training_lesson_progress', 'training_lessons',
    'training_module_completions', 'training_modules', 'training_recert_compliance_snapshots',
    'travel_grade_snapshots', 'travel_route_cache', 'undertime_reports', 'uniform_releases',
    'unmanned_post_reviews', 'user_notification_preferences', 'user_preferences',
    'website_applications', 'website_inquiries', 'website_leads_trash'
  ];
  t              text;
  v_oid          oid;
  still_open     text := '';
  auth_lost      text := '';
  svc_lost       text := '';
  rls_off        text := '';
  anon_admitted  text := '';
  missing        text := '';
  residue        text := '';
  seq_anon       text := '';
  problems       text[] := '{}';
BEGIN
  -- The list is the assertion's subject as well as the REVOKE's, so pin its size
  -- first: a list that lost entries in an edit would otherwise assert less and
  -- still report a clean run, which is the shape every guard in this repo fails by.
  IF coalesce(array_length(swept, 1), 0) <> 176 THEN
    problems := problems || format(
      'the sweep list holds %s entries, not the 176 the invariant reported on 2026-09-10 — the list has been edited without re-deriving it',
      coalesce(array_length(swept, 1), 0));
  END IF;

  FOREACH t IN ARRAY swept LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NULL THEN
      missing := missing || ' ' || t;
      CONTINUE;
    END IF;

    -- (1) THE POINT OF THE FILE. Any privilege at all, read three ways, because
    -- a REVOKE naming `anon` does not reach all three. Table-level ACLs are the
    -- ordinary case. COLUMN-level ACLs are cleared by `REVOKE ALL PRIVILEGES ON
    -- TABLE` — measured, not assumed — but not by a narrower revoke. Grants made
    -- to PUBLIC reach anon and are NOT cleared by `... FROM anon` at all
    -- (measured: the PUBLIC entry survives), so grantee 0 is read as anon here.
    -- A SELECT-only test would also pass a table on which anon still holds
    -- TRUNCATE, the one verb RLS does not gate and half the reason to ship this.
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = v_oid AND (a.grantee = 0 OR a.grantee = 'anon'::regrole)
    ) OR EXISTS (
      SELECT 1 FROM pg_attribute att, aclexplode(att.attacl) a
      WHERE att.attrelid = v_oid AND att.attnum > 0 AND NOT att.attisdropped
        AND (a.grantee = 0 OR a.grantee = 'anon'::regrole)
    ) THEN
      still_open := still_open || ' ' || t;
    END IF;

    -- (2) POSITIVE CONTROL, and the arm that makes this file safe to run on a
    -- live database: `authenticated` is what the entire signed-in app reads as.
    -- A revoke that reached it would be an agency-wide outage, and an assertion
    -- that only checked anon would be satisfied by it.
    IF NOT has_table_privilege('authenticated', v_oid, 'SELECT') THEN
      auth_lost := auth_lost || ' ' || t;
    END IF;

    -- (3) POSITIVE CONTROL. Every cron, every admin client and every DEFINER
    -- fallback reads as service_role.
    IF NOT has_table_privilege('service_role', v_oid, 'SELECT') THEN
      svc_lost := svc_lost || ' ' || t;
    END IF;

    -- (4) Membership of this class is defined over a table with RLS ON. A table
    -- here with RLS off would be the strictly worse `rls-off-table-granted`
    -- shape, which is fixed by capturing policies, not by revoking a grant.
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = v_oid AND relrowsecurity) THEN
      rls_off := rls_off || ' ' || t;
    END IF;

    -- (5) 🚨 THE LICENCE, RE-DERIVED AT APPLY TIME RATHER THAN INHERITED FROM THE
    -- AUDIT. "RLS admits anon no rows" is what makes revoking safe; it was true
    -- when the list was derived, and this asks the catalog again at the moment of
    -- application. If any of the 176 has since gained a permissive policy naming
    -- anon or PUBLIC, this file would be taking a read someone meant to work, and
    -- the whole transaction rolls back instead.
    IF EXISTS (
      SELECT 1 FROM pg_policy p
      WHERE p.polrelid = v_oid AND p.polpermissive
        AND EXISTS (
          SELECT 1 FROM unnest(p.polroles) pr
          WHERE pr = 0 OR pg_has_role('anon'::regrole, pr, 'USAGE')
        )
    ) THEN
      anon_admitted := anon_admitted || ' ' || t;
    END IF;
  END LOOP;

  -- (6) THE CLASS, NOT THE LIST. Everything above judges the 176 names written
  -- below; this re-derives the invariant's `deny-all-table-granted / anon` arm
  -- over EVERY table in `public` and requires it to be empty. That is what turns
  -- `verify:relation-grants` reporting zero into a fact about the database rather
  -- than a fact about a list somebody typed — a table this file forgot is caught
  -- here, by the same query the guard runs.
  SELECT coalesce(string_agg(' ' || x.relname, '' ORDER BY x.relname), '')
    INTO residue
  FROM (
    SELECT c.oid, c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity
      AND (
        EXISTS (
          SELECT 1 FROM aclexplode(c.relacl) a
          WHERE a.grantee = 0 OR a.grantee = 'anon'::regrole
        )
        OR EXISTS (
          SELECT 1 FROM pg_attribute att, aclexplode(att.attacl) a
          WHERE att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped
            AND (a.grantee = 0 OR a.grantee = 'anon'::regrole)
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = c.oid AND p.polpermissive
          AND EXISTS (
            SELECT 1 FROM unnest(p.polroles) pr
            WHERE pr = 0 OR pg_has_role('anon'::regrole, pr, 'USAGE')
          )
      )
  ) x;

  -- (7) Sequences are the other half of the invariant and RLS cannot gate one at
  -- all, so an anon grant there has nothing behind it. 20260909000000 closed them;
  -- assert they stayed closed rather than trusting that this file did not widen.
  SELECT coalesce(string_agg(' ' || c.relname, '' ORDER BY c.relname), '')
    INTO seq_anon
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'S'
    AND EXISTS (
      SELECT 1 FROM aclexplode(c.relacl) a
      WHERE a.grantee = 0 OR a.grantee = 'anon'::regrole
    );

  -- Every arm APPENDS; one exception is raised at the end naming all of them, so
  -- a red CI log is a complete worklist rather than the first item of one. Every
  -- append is format(), i.e. typed text: `text[] || 'a bare literal'` resolves to
  -- anyarray || anyarray and the block dies with `malformed array literal`
  -- instead of reporting anything.
  IF missing <> '' THEN
    problems := problems || format('named in the sweep list but not a relation in public:%s — the list names a table this database does not have', missing);
  END IF;
  IF still_open <> '' THEN
    problems := problems || format('anon STILL holds privileges on:%s — a REVOKE naming anon does NOT clear a grant made to PUBLIC, and PUBLIC reaches anon', still_open);
  END IF;
  IF auth_lost <> '' THEN
    problems := problems || format('authenticated LOST SELECT on:%s — the revoke was too broad; this is the signed-in app going dark, not a tidy-up', auth_lost);
  END IF;
  IF svc_lost <> '' THEN
    problems := problems || format('service_role LOST SELECT on:%s — the revoke was too broad; every cron and admin-client read goes through this role', svc_lost);
  END IF;
  IF rls_off <> '' THEN
    problems := problems || format('RLS is NOT enabled on:%s — that is the strictly worse rls-off-table-granted shape, which is fixed by capturing policies (see 20260910000000), not by revoking a grant', rls_off);
  END IF;
  IF anon_admitted <> '' THEN
    problems := problems || format('a PERMISSIVE policy admits anon on:%s — this table is no longer deny-all for anon, so revoking its grant would take a read that is meant to work; re-derive the list before re-running', anon_admitted);
  END IF;
  IF residue <> '' THEN
    problems := problems || format('the deny-all/anon class is not empty afterwards — still granted:%s — the sweep list is missing these', residue);
  END IF;
  IF seq_anon <> '' THEN
    problems := problems || format('anon holds privileges on public sequence(s):%s — RLS cannot gate a sequence, so nothing stands behind that grant', seq_anon);
  END IF;

  -- 🚨 THE EXCEPTION, ASSERTED IN BOTH DIRECTIONS. biometric_scans_id_seq is a
  -- SEQUENCE and is not in the list above, so nothing here should reach it — but
  -- "revoke everything from every session role" is precisely the reading of this
  -- file that would, and the failure it causes (the CrossChex import dying with
  -- 42501 on the next upload) surfaces in production rather than in any test.
  -- See scripts/lib/relation-grant-invariant.mjs EXCEPTIONS and 20260909000000.
  IF NOT has_sequence_privilege('authenticated', 'public.biometric_scans_id_seq', 'USAGE') THEN
    problems := problems || format('authenticated LOST USAGE on biometric_scans_id_seq — this grant is load-bearing for the CrossChex biometrics import (app/dashboard/admin/manhour/biometrics/upload/actions.ts inserts as the session role into a serial-id table); restore it');
  END IF;
  IF has_sequence_privilege('authenticated', 'public.biometric_scans_id_seq', 'UPDATE') THEN
    problems := problems || format('authenticated holds UPDATE (setval) on biometric_scans_id_seq — the deliberate exception is USAGE, SELECT only');
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;

  RAISE NOTICE 'anon revoked on % deny-all tables; the deny-all/anon class and every anon sequence grant in public are now empty; authenticated and service_role intact on all of them; biometric_scans_id_seq still USAGE,SELECT to authenticated and no setval',
    array_length(swept, 1);
END
$verify$;

COMMIT;
