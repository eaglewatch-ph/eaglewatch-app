-- Close legacy anonymous EXECUTE on the 117 application-owned functions audited
-- on 2026-09-16. ACL changes only: no function bodies/configuration are restated.
-- The 35 pg_trgm/unaccent functions are Supabase-owned extension helpers and are
-- deliberately excluded. They are invokers, not application data entry points.
-- Public website inquiry/application routes use supabaseAdmin (service_role).
-- All 64 trigger targets are bound; none of their tables permits anon writes.
-- The 53 invokers retain explicit authenticated/service_role grants. This also
-- preserves nested INVOKER callers, which the definer drift checker cannot see.
-- Three triggers lose effective authenticated EXECUTE inherited solely from
-- PUBLIC; EXECUTE is checked at CREATE TRIGGER, not when existing triggers fire.
-- No application RPC invokes these trigger-returning functions directly.
-- Missing signatures are skipped for replay environments lacking live-only
-- functions. Present targets must retain ownership and all other explicit ACLs.
DO $close_anon$
DECLARE
  signature text;
  target oid;
  before_fn record;
  after_fn record;
  before_acl jsonb;
  after_acl jsonb;
  before_triggers jsonb;
  after_triggers jsonb;
  problems text[] := ARRAY[]::text[];
  changed integer := 0;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'public._employees_sync_full_name()',
    'public._episode_backfill_start_on_employee_start_set()',
    'public._episode_code_sync()',
    'public._episode_lifecycle_on_status_change()',
    'public._episode_open_on_insert()',
    'public._movement_exit_sub_reason_sync()',
    'public._sync_previous_guard_codes_from_episodes()',
    'public.apply_supervisor_allowance(uuid,uuid,text,text,integer,text)',
    'public.augmentation_default_end_date()',
    'public.authorized_guards_on_date(uuid,date)',
    'public.awol_cases_touch_updated_at()',
    'public.awol_notices_touch_updated_at()',
    'public.awol_sync_notice_sequence()',
    'public.bulk_set_detachment_status(uuid[],text)',
    'public.bulk_undo_guard_movement(uuid[],uuid[])',
    'public.bump_last_accessibility()',
    'public.check_employee_email_uniqueness()',
    'public.ci_assignable_users()',
    'public.ci_guard_ownership()',
    'public.ci_guard_sharing()',
    'public.ci_stamp_cctv_steps()',
    'public.clear_supervisor_assignment_on_permanent_out()',
    'public.client_exam_duty_recency(uuid)',
    'public.client_exam_duty_stores(uuid,date,date)',
    'public.client_group_for_detachment(text,text,text,text)',
    'public.compute_dtr_shift_sums(uuid[],date,date)',
    'public.compute_inspection_score()',
    'public.daily_deployment_counts(date,date,uuid)',
    'public.dar_dashboard_metrics(date,date,uuid[])',
    'public.dar_entries_touch_updated_at()',
    'public.dar_handover_notes_touch_updated_at()',
    'public.dar_relief_coverage_touch_updated_at()',
    'public.deployment_distinct_guards(date,date,uuid)',
    'public.detachment_posts_touch_updated_at()',
    'public.detachment_supervisors_sa_uniqueness()',
    'public.doc201_due_by_month(date,integer)',
    'public.doc201_expired_backlog_by_detachment(date,date)',
    'public.doc201_expired_by_detachment(date)',
    'public.doc201_expired_history(date,date,uuid)',
    'public.doc201_expired_history_by_detachment(date,date)',
    'public.doc201_severe_by_guard(date,integer)',
    'public.dtr_is_extension(numeric,numeric,timestamp with time zone,timestamp with time zone,timestamp with time zone)',
    'public.dtr_row_is_extension(dtr_entries)',
    'public.duty_end_for_shift(uuid,date,text)',
    'public.employee_appraisals_touch_updated_at()',
    'public.employee_background_investigations_touch_updated_at()',
    'public.employee_canonical_full_name(text,text,text,text)',
    'public.employee_default_position_and_employment_type()',
    'public.employee_memorandums_touch_updated_at()',
    'public.employee_work_experience_touch_updated_at()',
    'public.enforce_biometric_violation_supervisor_columns()',
    'public.enforce_super_admin_floor()',
    'public.exit_backfill_date()',
    'public.f_unaccent(text)',
    'public.generate_uir_ref()',
    'public.get_guard_hire_cohorts()',
    'public.get_undated_prior_stint_counts()',
    'public.gm_sla_metrics()',
    'public.gm_type_counts(date)',
    'public.gps_misfiled_soundoff_clusters(integer,numeric,integer,numeric)',
    'public.guard_uirs_set_client_id()',
    'public.idof_entries_touch_updated_at()',
    'public.is_undated_exit(date,text)',
    'public.last_inspection_at_detachment(uuid)',
    'public.last_inspection_at_planet_sports_detachment(uuid)',
    'public.log_employee_name_change()',
    'public.log_employee_status_change()',
    'public.log_non_conforming_tag_audit()',
    'public.manhour_crosscheck_observed_shifts(date,date,text,uuid[])',
    'public.manhour_crosscheck_trend(date,date,text[],text,uuid[])',
    'public.merge_detachment(uuid,uuid)',
    'public.name_jaccard_similarity(text,text)',
    'public.name_tokens(text)',
    'public.nav_counts()',
    'public.notification_audience_is_valid(jsonb)',
    'public.notification_center_counts()',
    'public.notify_new_website_lead()',
    'public.post_owner_announcement(text,boolean)',
    'public.post_proposals_touch_updated_at()',
    'public.prescribed_hours_for_shift(uuid,date,text)',
    'public.recompute_last_accessibility_on_delete()',
    'public.revoke_account_on_employee_offboard()',
    'public.sa_last_submission_at(uuid)',
    'public.set_inspection_ref()',
    'public.set_planet_sports_inspection_ref()',
    'public.set_updated_at()',
    'public.snapshot_detachment_shift()',
    'public.snapshot_dtr_confirmation()',
    'public.snapshot_employee_document_record()',
    'public.snapshot_guard_movement()',
    'public.snapshot_guard_soundoff_pre_update()',
    'public.snapshot_ias_record()',
    'public.snapshot_supervisor_profile()',
    'public.sync_accessibility_on_account_link()',
    'public.sync_detachment_supervisors(uuid,jsonb)',
    'public.sync_latest_uniform_release()',
    'public.sync_sa_store_assignments_on_store_change()',
    'public.sync_sa_store_assignments_on_supervisor_change()',
    'public.tg_dsa_audit()',
    'public.tg_enforce_single_open_tier_version()',
    'public.touch_non_conforming_tags_updated_at()',
    'public.touch_updated_at()',
    'public.training_ack_no_update()',
    'public.trg_recompute_dtr_flags()',
    'public.uir_monthly_counts(uuid[],timestamp with time zone,timestamp with time zone)',
    'public.uir_monthly_counts_by_risk(uuid[],timestamp with time zone,timestamp with time zone)',
    'public.uir_queue_section(uuid[],uuid[],text,uuid,text,timestamp with time zone,timestamp with time zone,text,boolean,integer,integer)',
    'public.uir_scope_count(uuid[],uuid[],text,uuid,timestamp with time zone,timestamp with time zone,text)',
    'public.uir_shortfall(uuid[],uuid[],date,date)',
    'public.uir_stats_base(jsonb)',
    'public.uir_stats_reviewers()',
    'public.uir_stats_rows(jsonb,uuid,integer)',
    'public.uniform_releases_touch_updated_at()',
    'public.upsert_dtr_from_dar()',
    'public.upsert_dtr_from_soundoff()',
    'public.user_preferences_touch_updated_at()',
    'public.wrongly_pinned_detachments(integer,numeric,numeric,numeric,numeric,integer,integer)'
  ] LOOP
    target := to_regprocedure(signature);
    IF target IS NULL THEN CONTINUE; END IF;
    SELECT prosrc, proconfig, prosecdef, proowner, prorettype INTO before_fn FROM pg_proc WHERE oid=target;
    IF before_fn.proowner <> 'postgres'::regrole OR EXISTS (
      SELECT FROM pg_depend WHERE classid='pg_proc'::regclass AND objid=target
        AND refclassid='pg_extension'::regclass AND deptype='e'
    ) THEN
      problems := problems || format('%s changed ownership or became extension-managed',signature);
      CONTINUE;
    END IF;
    SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.grantee,a.grantor,a.privilege_type),'[]'::jsonb)
      INTO before_acl FROM aclexplode(coalesce((SELECT proacl FROM pg_proc WHERE oid=target),acldefault('f',before_fn.proowner))) a
      WHERE a.grantee NOT IN (0,'anon'::regrole);
    SELECT coalesce(jsonb_agg(jsonb_build_array(oid,tgrelid,tgenabled,pg_get_triggerdef(oid)) ORDER BY oid),'[]'::jsonb)
      INTO before_triggers FROM pg_trigger WHERE tgfoid=target;

    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon',signature);
    changed := changed + 1;

    IF has_function_privilege('anon',target,'EXECUTE') THEN
      problems := problems || format('%s still permits anon EXECUTE',signature);
    END IF;
    IF NOT has_function_privilege('service_role',target,'EXECUTE') THEN
      problems := problems || format('%s lost service_role EXECUTE',signature);
    END IF;
    IF before_fn.prorettype NOT IN ('trigger'::regtype,'event_trigger'::regtype)
       AND NOT has_function_privilege('authenticated',target,'EXECUTE') THEN
      problems := problems || format('%s lacks authenticated EXECUTE needed by invoker callers',signature);
    END IF;
    SELECT prosrc,proconfig,prosecdef,proowner,prorettype INTO after_fn FROM pg_proc WHERE oid=target;
    SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.grantee,a.grantor,a.privilege_type),'[]'::jsonb)
      INTO after_acl FROM aclexplode(coalesce((SELECT proacl FROM pg_proc WHERE oid=target),acldefault('f',before_fn.proowner))) a
      WHERE a.grantee NOT IN (0,'anon'::regrole);
    SELECT coalesce(jsonb_agg(jsonb_build_array(oid,tgrelid,tgenabled,pg_get_triggerdef(oid)) ORDER BY oid),'[]'::jsonb)
      INTO after_triggers FROM pg_trigger WHERE tgfoid=target;
    IF before_fn IS DISTINCT FROM after_fn OR before_acl IS DISTINCT FROM after_acl OR before_triggers IS DISTINCT FROM after_triggers THEN
      problems := problems || format('%s changed beyond the intended PUBLIC/anon ACLs',signature);
    END IF;
  END LOOP;
  IF cardinality(problems)>0 THEN
    RAISE EXCEPTION 'anon revoke: % postcondition(s) failed: %',cardinality(problems),array_to_string(problems,E'\n');
  END IF;
  RAISE NOTICE 'anon revoke: % existing application functions checked; extension helpers unchanged',changed;
END;
$close_anon$;
