-- Tier 3 item 11: move 25 backup/scratch tables out of the API-exposed
-- public schema into a private `backups` schema. Clears all 11
-- rls_disabled_in_public ERRORs, 20 no_primary_key INFOs and the backup-table
-- share of rls_enabled_no_policy. Data is preserved; the schema is not in
-- PostgREST's exposed list, so nothing is API-reachable. No app code, DB
-- function, or view references any of these tables (verified 2026-08-06).
-- ALTER TABLE IF EXISTS makes this a clean no-op on replay-from-zero DBs
-- where the ad-hoc prod backups never existed.

CREATE SCHEMA IF NOT EXISTS backups;

REVOKE ALL ON SCHEMA backups FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA backups TO service_role;

ALTER TABLE IF EXISTS public._backup_episode_start_backfill_20260728 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._backup_legacy_end_date_revert_20260728 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._backup_stale_end_date_20260728 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._backup_terminal_det_cleanup_employees SET SCHEMA backups;
ALTER TABLE IF EXISTS public._backup_terminal_det_cleanup_episodes SET SCHEMA backups;
ALTER TABLE IF EXISTS public._bak_dutyslot_det_20260701 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._bak_dutyslot_idof_20260701 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._bak_zabarte_dtr_20260727 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._bak_zabarte_soundoff_shift_20260727 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._dtr_dayoff_repair_backup_20260702 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._dtr_held_chore_backup_20260702 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._dtr_micro_chore_backup_20260702 SET SCHEMA backups;
ALTER TABLE IF EXISTS public._soundoff_micro_chore_backup_20260702 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.dtr_entries_backup_20260603 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_backup_20260623 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_backup_20260703 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_backup_20260709 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_backup_20260720 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_backup_20260805 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_backup_awol_20260607 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_fullname_canonical_backup_20260604 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.employees_name_fix_backup_20260604 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.gm_import_revert_audit_backup_20260603 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.gm_import_revert_backup_20260603 SET SCHEMA backups;
ALTER TABLE IF EXISTS public.guard_soundoffs_blip_backup_20260603 SET SCHEMA backups;

-- Belt and braces: even if a role held a table-level grant, the missing
-- schema USAGE blocks access; strip table grants too.
REVOKE ALL ON ALL TABLES IN SCHEMA backups FROM PUBLIC, anon, authenticated;
