-- Perf sweep phase 1 — FK index coverage + dead-index cleanup
--
-- Why: Supabase advisors flagged 103 unindexed foreign keys, 1 duplicate
-- index, and 15 unused indexes (2026-05-09 baseline). Unindexed FKs cause
-- seq scans on the parent table when joining or filtering by the FK
-- column; on tables like dtr_entries (lots of rows) and the various
-- guard_* report tables this shows up as visible page lag. One migration
-- fixes the whole schema.
--
-- The CREATE INDEX block uses IF NOT EXISTS so re-running is safe. We do
-- NOT use CONCURRENTLY (which would require running outside a transaction
-- and complicates the migration runner). Locks are short — these are
-- tables in the low-thousands of rows except dtr_entries / employees /
-- soundoffs which are tens of thousands; index build is sub-second.
--
-- Dead-index drops are CONSERVATIVE: we keep audit_log's indexes (compliance
-- queries that may not have run yet), the GIN index on employees.emails (likely
-- needed for email-based lookup we haven't wired up yet), and
-- idx_dtr_confirmation_audit_detachment_date (shipped 2026-05-06, idx_scan=0
-- only because it's new).

------------------------------------------------------------------
-- 1. Add covering indexes for 103 unindexed FKs
--    (advisor: unindexed_foreign_keys, all 103 instances)
------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_admin_impersonations_target_user_id ON public.admin_impersonations (target_user_id);
CREATE INDEX IF NOT EXISTS idx_augmentation_reports_augmenting_guard_id ON public.augmentation_reports (augmenting_guard_id);
CREATE INDEX IF NOT EXISTS idx_augmentation_reports_covered_guard_id ON public.augmentation_reports (covered_guard_id);
CREATE INDEX IF NOT EXISTS idx_augmentation_reports_reviewer_id ON public.augmentation_reports (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_augmentation_reports_submitted_by ON public.augmentation_reports (submitted_by);
CREATE INDEX IF NOT EXISTS idx_augmentation_reports_supervisor_id ON public.augmentation_reports (supervisor_id);
CREATE INDEX IF NOT EXISTS idx_back_to_duty_requests_reviewer_id ON public.back_to_duty_requests (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_back_to_duty_requests_submitted_by ON public.back_to_duty_requests (submitted_by);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_guard_id ON public.beyond_12_hours (guard_id);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_reviewer_id ON public.beyond_12_hours (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_store_id ON public.beyond_12_hours (store_id);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_submitted_by ON public.beyond_12_hours (submitted_by);
CREATE INDEX IF NOT EXISTS idx_branch_guard_slots_employee_id ON public.branch_guard_slots (employee_id);
CREATE INDEX IF NOT EXISTS idx_demand_snapshots_top_streak_guard_id ON public.demand_snapshots (top_streak_guard_id);
CREATE INDEX IF NOT EXISTS idx_detachment_augmentation_counts_updated_by ON public.detachment_augmentation_counts (updated_by);
CREATE INDEX IF NOT EXISTS idx_detachments_batch_id ON public.detachments (batch_id);
CREATE INDEX IF NOT EXISTS idx_detachments_client_id ON public.detachments (client_id);
CREATE INDEX IF NOT EXISTS idx_dmc_added_guards_added_by ON public.dmc_added_guards (added_by);
CREATE INDEX IF NOT EXISTS idx_dmc_added_guards_guard_id ON public.dmc_added_guards (guard_id);
CREATE INDEX IF NOT EXISTS idx_dtr_entries_confirmed_by ON public.dtr_entries (confirmed_by);
CREATE INDEX IF NOT EXISTS idx_dtr_entries_manually_edited_by ON public.dtr_entries (manually_edited_by);
CREATE INDEX IF NOT EXISTS idx_dtr_entries_store_id ON public.dtr_entries (store_id);
CREATE INDEX IF NOT EXISTS idx_duty_extensions_detachment_id ON public.duty_extensions (detachment_id);
CREATE INDEX IF NOT EXISTS idx_duty_extensions_reviewer_id ON public.duty_extensions (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_duty_extensions_soundoff_id ON public.duty_extensions (soundoff_id);
CREATE INDEX IF NOT EXISTS idx_duty_extensions_submitted_by ON public.duty_extensions (submitted_by);
CREATE INDEX IF NOT EXISTS idx_employee_addresses_employee_id ON public.employee_addresses (employee_id);
CREATE INDEX IF NOT EXISTS idx_employee_contacts_employee_id ON public.employee_contacts (employee_id);
CREATE INDEX IF NOT EXISTS idx_employee_dependents_employee_id ON public.employee_dependents (employee_id);
CREATE INDEX IF NOT EXISTS idx_employees_store_id ON public.employees (store_id);
CREATE INDEX IF NOT EXISTS idx_employees_user_id ON public.employees (user_id);
CREATE INDEX IF NOT EXISTS idx_guard_mounting_reports_reviewer_id ON public.guard_mounting_reports (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_guard_mounting_reports_submitted_by ON public.guard_mounting_reports (submitted_by);
CREATE INDEX IF NOT EXISTS idx_guard_mounting_reports_supervisor_id ON public.guard_mounting_reports (supervisor_id);
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_ao_sic_id ON public.guard_movement_reports (ao_sic_id);
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_borrowed_to_detachment_id ON public.guard_movement_reports (borrowed_to_detachment_id);
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_duplicate_of ON public.guard_movement_reports (duplicate_of);
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_edited_by ON public.guard_movement_reports (edited_by);
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_reviewer_id ON public.guard_movement_reports (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_submitted_by ON public.guard_movement_reports (submitted_by);
CREATE INDEX IF NOT EXISTS idx_guard_movement_reports_supervisor_id ON public.guard_movement_reports (supervisor_id);
CREATE INDEX IF NOT EXISTS idx_guard_slot_history_changed_by ON public.guard_slot_history (changed_by);
CREATE INDEX IF NOT EXISTS idx_guard_slot_history_new_employee_id ON public.guard_slot_history (new_employee_id);
CREATE INDEX IF NOT EXISTS idx_guard_slot_history_old_employee_id ON public.guard_slot_history (old_employee_id);
CREATE INDEX IF NOT EXISTS idx_guard_soundoffs_guard_id ON public.guard_soundoffs (guard_id);
CREATE INDEX IF NOT EXISTS idx_guard_soundoffs_last_edited_by ON public.guard_soundoffs (last_edited_by);
CREATE INDEX IF NOT EXISTS idx_guard_soundoffs_store_id ON public.guard_soundoffs (store_id);
CREATE INDEX IF NOT EXISTS idx_guard_soundoffs_submitted_by ON public.guard_soundoffs (submitted_by);
CREATE INDEX IF NOT EXISTS idx_guard_uirs_approved_by ON public.guard_uirs (approved_by);
CREATE INDEX IF NOT EXISTS idx_guard_uirs_rejected_by ON public.guard_uirs (rejected_by);
CREATE INDEX IF NOT EXISTS idx_guard_uirs_reviewer_id ON public.guard_uirs (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_guard_uirs_submitted_by ON public.guard_uirs (submitted_by);
CREATE INDEX IF NOT EXISTS idx_holidays_created_by ON public.holidays (created_by);
CREATE INDEX IF NOT EXISTS idx_idof_entries_created_by ON public.idof_entries (created_by);
CREATE INDEX IF NOT EXISTS idx_leave_3rd_day_status_reviewer_id ON public.leave_3rd_day_status (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_leave_3rd_day_status_submitted_by ON public.leave_3rd_day_status (submitted_by);
CREATE INDEX IF NOT EXISTS idx_leave_applications_reviewer_id ON public.leave_applications (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_leave_applications_store_id ON public.leave_applications (store_id);
CREATE INDEX IF NOT EXISTS idx_leave_applications_submitted_by ON public.leave_applications (submitted_by);
CREATE INDEX IF NOT EXISTS idx_non_conforming_tag_audits_changed_by ON public.non_conforming_tag_audits (changed_by);
CREATE INDEX IF NOT EXISTS idx_non_conforming_tags_label_id ON public.non_conforming_tags (label_id);
CREATE INDEX IF NOT EXISTS idx_non_conforming_tags_resolved_by ON public.non_conforming_tags (resolved_by);
CREATE INDEX IF NOT EXISTS idx_non_conforming_tags_tagged_by ON public.non_conforming_tags (tagged_by);
CREATE INDEX IF NOT EXISTS idx_sa_accessibility_reports_reviewer_id ON public.sa_accessibility_reports (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_sa_accessibility_reports_sa_id ON public.sa_accessibility_reports (sa_id);
CREATE INDEX IF NOT EXISTS idx_sa_accessibility_reports_store_id ON public.sa_accessibility_reports (store_id);
CREATE INDEX IF NOT EXISTS idx_sa_accessibility_reports_submitted_by ON public.sa_accessibility_reports (submitted_by);
CREATE INDEX IF NOT EXISTS idx_sa_critical_incidents_approved_by ON public.sa_critical_incidents (approved_by);
CREATE INDEX IF NOT EXISTS idx_sa_critical_incidents_resolved_by ON public.sa_critical_incidents (resolved_by);
CREATE INDEX IF NOT EXISTS idx_sa_critical_incidents_reviewer_id ON public.sa_critical_incidents (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_sa_critical_incidents_sa_id ON public.sa_critical_incidents (sa_id);
CREATE INDEX IF NOT EXISTS idx_sa_critical_incidents_store_id ON public.sa_critical_incidents (store_id);
CREATE INDEX IF NOT EXISTS idx_sa_critical_incidents_submitted_by ON public.sa_critical_incidents (submitted_by);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_det_detachment_id ON public.sa_inspections_det (detachment_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_det_sa_id ON public.sa_inspections_det (sa_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_det_submitted_by ON public.sa_inspections_det (submitted_by);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_planet_sports_det_detachment_id ON public.sa_inspections_planet_sports_det (detachment_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_planet_sports_det_sa_id ON public.sa_inspections_planet_sports_det (sa_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_planet_sports_det_submitted_by ON public.sa_inspections_planet_sports_det (submitted_by);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_planet_sports_sp_guard_id ON public.sa_inspections_planet_sports_sp (guard_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_planet_sports_sp_sa_id ON public.sa_inspections_planet_sports_sp (sa_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_sp_guard_id ON public.sa_inspections_sp (guard_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_sp_sa_id ON public.sa_inspections_sp (sa_id);
CREATE INDEX IF NOT EXISTS idx_sa_inspections_sp_submitted_by ON public.sa_inspections_sp (submitted_by);
CREATE INDEX IF NOT EXISTS idx_sa_other_activities_submitted_by ON public.sa_other_activities (submitted_by);
CREATE INDEX IF NOT EXISTS idx_sa_payroll_cell_overrides_edited_by ON public.sa_payroll_cell_overrides (edited_by);
CREATE INDEX IF NOT EXISTS idx_sa_payroll_dmcs_payroll_period_id ON public.sa_payroll_dmcs (payroll_period_id);
CREATE INDEX IF NOT EXISTS idx_sa_payroll_dmcs_reviewer_id ON public.sa_payroll_dmcs (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_sa_soundoffs_last_edited_by ON public.sa_soundoffs (last_edited_by);
CREATE INDEX IF NOT EXISTS idx_sa_soundoffs_sa_id ON public.sa_soundoffs (sa_id);
CREATE INDEX IF NOT EXISTS idx_sa_soundoffs_submitted_by ON public.sa_soundoffs (submitted_by);
CREATE INDEX IF NOT EXISTS idx_sa_store_assignments_store_id ON public.sa_store_assignments (store_id);
CREATE INDEX IF NOT EXISTS idx_store_types_client_id ON public.store_types (client_id);
CREATE INDEX IF NOT EXISTS idx_stores_batch_id ON public.stores (batch_id);
CREATE INDEX IF NOT EXISTS idx_stores_client_id ON public.stores (client_id);
CREATE INDEX IF NOT EXISTS idx_stores_detachment_id ON public.stores (detachment_id);
CREATE INDEX IF NOT EXISTS idx_stores_store_type_id ON public.stores (store_type_id);
CREATE INDEX IF NOT EXISTS idx_temp_out_guards_detachment_id ON public.temp_out_guards (detachment_id);
CREATE INDEX IF NOT EXISTS idx_undertime_reports_detachment_id ON public.undertime_reports (detachment_id);
CREATE INDEX IF NOT EXISTS idx_undertime_reports_reviewer_id ON public.undertime_reports (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_undertime_reports_soundoff_id ON public.undertime_reports (soundoff_id);
CREATE INDEX IF NOT EXISTS idx_undertime_reports_submitted_by ON public.undertime_reports (submitted_by);
CREATE INDEX IF NOT EXISTS idx_unmanned_post_reviews_reviewer_id ON public.unmanned_post_reviews (reviewer_id);

------------------------------------------------------------------
-- 2. Drop the duplicate index on dtr_entries
--    Both indexes have identical definitions; keep the one whose
--    name follows the {table}_{cols} convention.
------------------------------------------------------------------

DROP INDEX IF EXISTS public.idx_dtr_detachment_date;

------------------------------------------------------------------
-- 3. Drop unused indexes on transactional tables (idx_scan = 0)
--    Conservative — keeping audit_log indexes (compliance), the
--    GIN index on employees.emails (anticipated email lookup), and
--    idx_dtr_confirmation_audit_detachment_date (shipped 3 days ago,
--    idx_scan=0 only because of recency).
------------------------------------------------------------------

DROP INDEX IF EXISTS public.leave_3rd_day_status_movement_idx;
DROP INDEX IF EXISTS public.idx_leave_3rd_day_status_guard;
DROP INDEX IF EXISTS public.idx_dtr_edited;
DROP INDEX IF EXISTS public.idx_leave_applications_guard_dates;
DROP INDEX IF EXISTS public.idx_undertime_status;
DROP INDEX IF EXISTS public.idx_gsh_time;
DROP INDEX IF EXISTS public.idx_sa_payroll_status;
DROP INDEX IF EXISTS public.idx_holidays_client_id;
DROP INDEX IF EXISTS public.idx_nct_audits_tag;

------------------------------------------------------------------
-- Post-flight: re-run get_advisors performance and confirm
-- unindexed_foreign_keys = 0 and duplicate_index = 0.
------------------------------------------------------------------
