-- Resolve the remaining Supabase security-advisor WARN items on functions.
-- Two classes:
--
-- A. function_search_path_mutable (lint 0011, 34 fns) — pin a non-mutable
--    search_path. `public, extensions, pg_temp` keeps unqualified references to
--    our public objects (and pg_trgm in `extensions`, if ever moved) resolving,
--    while making the path immutable (pg_catalog is always implicitly first).
--
-- B. anon/authenticated_security_definer_function_executable (lints 0028/0029,
--    41 fns) — SECURITY DEFINER functions were EXECUTE-able by anon/authenticated
--    via /rest/v1/rpc/* purely through the default PUBLIC grant. Revoke that.
--    Classification (verified against every .rpc() call site in app code):
--      • 27 fns are trigger/event-trigger handlers, pg_cron jobs, internal
--        maintenance, or admin-only (audit_log_stats, called solely via the
--        service-role admin client) → revoke from PUBLIC, anon, authenticated;
--        keep service_role. Triggers fire regardless of EXECUTE; cron runs as
--        the owner; SECURITY DEFINER callers use the owner's rights, so internal
--        call chains are unaffected.
--      • 14 fns are genuine RPCs the app invokes as the signed-in user (server
--        client = `authenticated`) → revoke from PUBLIC, anon; keep
--        authenticated + service_role. (These intentionally remain
--        authenticated-executable; lint 0029 stays as accepted-by-design.)
--
-- Not addressed here (documented, deliberately deferred):
--   • extension_in_public (pg_trgm): moving it risks the live GIN fuzzy-search
--     indexes + any unqualified trgm calls; low-value WARN, separate careful PR.
--   • materialized_view_in_api (v_dtr_consecutive_streaks): must stay
--     authenticated-selectable so the security_invoker view v_dtr_duty_streak_current
--     can read it; anon already revoked in 20260601_130000.
--   • auth_leaked_password_protection: Auth dashboard toggle, not SQL.
--   • rls_enabled_no_policy (rate_limit_buckets, deployment_soundoffs): RLS on +
--     no policy = deny-all, which is intentional (service-role-only / feature
--     not yet live).

-- ============================================================================
-- A. Pin search_path on 34 functions (lint 0011)
-- ============================================================================
alter function public._episode_code_sync() set search_path = public, extensions, pg_temp;
alter function public._episode_lifecycle_on_status_change() set search_path = public, extensions, pg_temp;
alter function public._episode_open_on_insert() set search_path = public, extensions, pg_temp;
alter function public._sync_previous_guard_codes_from_episodes() set search_path = public, extensions, pg_temp;
alter function public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date) set search_path = public, extensions, pg_temp;
alter function public.bulk_set_detachment_status(p_ids uuid[], p_status text) set search_path = public, extensions, pg_temp;
alter function public.check_employee_email_uniqueness() set search_path = public, extensions, pg_temp;
alter function public.compute_inspection_score() set search_path = public, extensions, pg_temp;
alter function public.dar_dashboard_metrics(p_date_from date, p_date_to date, p_det_ids uuid[]) set search_path = public, extensions, pg_temp;
alter function public.dar_entries_touch_updated_at() set search_path = public, extensions, pg_temp;
alter function public.dar_handover_notes_touch_updated_at() set search_path = public, extensions, pg_temp;
alter function public.dar_relief_coverage_touch_updated_at() set search_path = public, extensions, pg_temp;
alter function public.dar_save_entry_locked(p_detachment_id uuid, p_work_date date, p_post_id uuid, p_shift text, p_guard_id uuid, p_status_code text, p_time_in timestamp with time zone, p_time_out timestamp with time zone, p_unmanned_reason text, p_photo_urls text[], p_updated_by uuid, p_is_late boolean, p_client_updated_at timestamp with time zone) set search_path = public, extensions, pg_temp;
alter function public.detachment_posts_touch_updated_at() set search_path = public, extensions, pg_temp;
alter function public.detachment_supervisors_sa_uniqueness() set search_path = public, extensions, pg_temp;
alter function public.duty_end_for_shift(p_detachment_id uuid, p_work_date date, p_shift text) set search_path = public, extensions, pg_temp;
alter function public.employee_memorandums_touch_updated_at() set search_path = public, extensions, pg_temp;
alter function public.get_employee_status_counts() set search_path = public, extensions, pg_temp;
alter function public.gm_sla_metrics() set search_path = public, extensions, pg_temp;
alter function public.gm_type_counts() set search_path = public, extensions, pg_temp;
alter function public.idof_entries_touch_updated_at() set search_path = public, extensions, pg_temp;
alter function public.last_inspection_at_detachment(p_detachment_id uuid) set search_path = public, extensions, pg_temp;
alter function public.last_inspection_at_planet_sports_detachment(p_detachment_id uuid) set search_path = public, extensions, pg_temp;
alter function public.merge_detachment(src uuid, dst uuid) set search_path = public, extensions, pg_temp;
alter function public.nav_counts() set search_path = public, extensions, pg_temp;
alter function public.prescribed_hours_for_shift(p_detachment_id uuid, p_work_date date, p_shift text) set search_path = public, extensions, pg_temp;
alter function public.sa_last_submission_at(p_submitted_by uuid) set search_path = public, extensions, pg_temp;
alter function public.set_incident_ref() set search_path = public, extensions, pg_temp;
alter function public.set_inspection_ref() set search_path = public, extensions, pg_temp;
alter function public.set_planet_sports_inspection_ref() set search_path = public, extensions, pg_temp;
alter function public.set_updated_at() set search_path = public, extensions, pg_temp;
alter function public.snapshot_detachment_shift() set search_path = public, extensions, pg_temp;
alter function public.tg_enforce_single_open_tier_version() set search_path = public, extensions, pg_temp;
alter function public.touch_non_conforming_tags_updated_at() set search_path = public, extensions, pg_temp;

-- ============================================================================
-- B1. Revoke REST EXECUTE on non-RPC SECURITY DEFINER functions (lints 0028/0029)
--     triggers / event-triggers / pg_cron / internal maintenance / admin-only.
--     Keep service_role only.
-- ============================================================================
revoke execute on function public._audit_previous_guard_codes_drift() from public, anon, authenticated; grant execute on function public._audit_previous_guard_codes_drift() to service_role;
revoke execute on function public.audit_log_stats() from public, anon, authenticated; grant execute on function public.audit_log_stats() to service_role;
revoke execute on function public.bump_last_accessibility() from public, anon, authenticated; grant execute on function public.bump_last_accessibility() to service_role;
revoke execute on function public.compute_dar_roster_snapshot(p_date date) from public, anon, authenticated; grant execute on function public.compute_dar_roster_snapshot(p_date date) to service_role;
revoke execute on function public.cron_dar_check_deadlines() from public, anon, authenticated; grant execute on function public.cron_dar_check_deadlines() to service_role;
revoke execute on function public.cron_materialize_due_requests() from public, anon, authenticated; grant execute on function public.cron_materialize_due_requests() to service_role;
revoke execute on function public.enforce_admin_movement_acked() from public, anon, authenticated; grant execute on function public.enforce_admin_movement_acked() to service_role;
revoke execute on function public.enforce_biometric_violation_supervisor_columns() from public, anon, authenticated; grant execute on function public.enforce_biometric_violation_supervisor_columns() to service_role;
revoke execute on function public.enforce_super_admin_floor() from public, anon, authenticated; grant execute on function public.enforce_super_admin_floor() to service_role;
revoke execute on function public.generate_uir_ref() from public, anon, authenticated; grant execute on function public.generate_uir_ref() to service_role;
revoke execute on function public.handle_new_user() from public, anon, authenticated; grant execute on function public.handle_new_user() to service_role;
revoke execute on function public.log_employee_status_change() from public, anon, authenticated; grant execute on function public.log_employee_status_change() to service_role;
revoke execute on function public.log_non_conforming_tag_audit() from public, anon, authenticated; grant execute on function public.log_non_conforming_tag_audit() to service_role;
revoke execute on function public.recalc_deviations_for_detachment(p_detachment_id uuid, p_from_date date, p_to_date date) from public, anon, authenticated; grant execute on function public.recalc_deviations_for_detachment(p_detachment_id uuid, p_from_date date, p_to_date date) to service_role;
revoke execute on function public.refresh_consecutive_streaks() from public, anon, authenticated; grant execute on function public.refresh_consecutive_streaks() to service_role;
revoke execute on function public.rls_auto_enable() from public, anon, authenticated; grant execute on function public.rls_auto_enable() to service_role;
revoke execute on function public.snapshot_detachment_shift() from public, anon, authenticated; grant execute on function public.snapshot_detachment_shift() to service_role;
revoke execute on function public.snapshot_dtr_confirmation() from public, anon, authenticated; grant execute on function public.snapshot_dtr_confirmation() to service_role;
revoke execute on function public.snapshot_guard_movement() from public, anon, authenticated; grant execute on function public.snapshot_guard_movement() to service_role;
revoke execute on function public.snapshot_guard_soundoff_pre_update() from public, anon, authenticated; grant execute on function public.snapshot_guard_soundoff_pre_update() to service_role;
revoke execute on function public.snapshot_supervisor_profile() from public, anon, authenticated; grant execute on function public.snapshot_supervisor_profile() to service_role;
revoke execute on function public.sync_sa_store_assignments_on_store_change() from public, anon, authenticated; grant execute on function public.sync_sa_store_assignments_on_store_change() to service_role;
revoke execute on function public.sync_sa_store_assignments_on_supervisor_change() from public, anon, authenticated; grant execute on function public.sync_sa_store_assignments_on_supervisor_change() to service_role;
revoke execute on function public.tg_dsa_audit() from public, anon, authenticated; grant execute on function public.tg_dsa_audit() to service_role;
revoke execute on function public.trg_recompute_dtr_flags() from public, anon, authenticated; grant execute on function public.trg_recompute_dtr_flags() to service_role;
revoke execute on function public.upsert_dtr_from_dar() from public, anon, authenticated; grant execute on function public.upsert_dtr_from_dar() to service_role;
revoke execute on function public.upsert_dtr_from_soundoff() from public, anon, authenticated; grant execute on function public.upsert_dtr_from_soundoff() to service_role;

-- ============================================================================
-- B2. Genuine app RPCs (called as the signed-in user) — drop anon only,
--     keep authenticated + service_role.
-- ============================================================================
revoke execute on function public.compute_demand_snapshot(p_date date) from public, anon; grant execute on function public.compute_demand_snapshot(p_date date) to authenticated, service_role;
revoke execute on function public.detachment_posts_swap_order(p_id uuid, p_direction text) from public, anon; grant execute on function public.detachment_posts_swap_order(p_id uuid, p_direction text) to authenticated, service_role;
revoke execute on function public.dmc_regenerate(p_detachment_id uuid, p_period_code text, p_period_type text, p_period_start date, p_period_end date, p_client_id uuid, p_reason text, p_actor uuid) from public, anon; grant execute on function public.dmc_regenerate(p_detachment_id uuid, p_period_code text, p_period_type text, p_period_start date, p_period_end date, p_client_id uuid, p_reason text, p_actor uuid) to authenticated, service_role;
revoke execute on function public.get_cron_job_runs(p_limit integer) from public, anon; grant execute on function public.get_cron_job_runs(p_limit integer) to authenticated, service_role;
revoke execute on function public.get_employee_status_counts() from public, anon; grant execute on function public.get_employee_status_counts() to authenticated, service_role;
revoke execute on function public.get_queue_metrics() from public, anon; grant execute on function public.get_queue_metrics() to authenticated, service_role;
revoke execute on function public.has_blocking_tag(p_employee_id uuid) from public, anon; grant execute on function public.has_blocking_tag(p_employee_id uuid) to authenticated, service_role;
revoke execute on function public.materialize_one_request(p_request_id uuid, p_actor_role text) from public, anon; grant execute on function public.materialize_one_request(p_request_id uuid, p_actor_role text) to authenticated, service_role;
revoke execute on function public.next_ias_blotter_no() from public, anon; grant execute on function public.next_ias_blotter_no() to authenticated, service_role;
revoke execute on function public.pending_users_count() from public, anon; grant execute on function public.pending_users_count() to authenticated, service_role;
revoke execute on function public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date) from public, anon; grant execute on function public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date) to authenticated, service_role;
revoke execute on function public.sa_save_duty_shift(p_detachment_id uuid, p_shift text, p_start time without time zone, p_end time without time zone) from public, anon; grant execute on function public.sa_save_duty_shift(p_detachment_id uuid, p_shift text, p_start time without time zone, p_end time without time zone) to authenticated, service_role;
revoke execute on function public.submit_accessibility_report(p_employee_id uuid, p_contact_number text, p_civil_status text, p_address_line_1 text, p_address_line_2 text, p_city text, p_mode_of_transportation text, p_travel_time_to_detachment text, p_travel_time_home text, p_children_visit_frequency text, p_spouse_visit_frequency text, p_had_changes boolean, p_changed_fields text[]) from public, anon; grant execute on function public.submit_accessibility_report(p_employee_id uuid, p_contact_number text, p_civil_status text, p_address_line_1 text, p_address_line_2 text, p_city text, p_mode_of_transportation text, p_travel_time_to_detachment text, p_travel_time_home text, p_children_visit_frequency text, p_spouse_visit_frequency text, p_had_changes boolean, p_changed_fields text[]) to authenticated, service_role;
revoke execute on function public.submit_profile_setup(p_guard_code text, p_first_name text, p_middle_name text, p_last_name text, p_suffix text, p_contact_number text) from public, anon; grant execute on function public.submit_profile_setup(p_guard_code text, p_first_name text, p_middle_name text, p_last_name text, p_suffix text, p_contact_number text) to authenticated, service_role;
