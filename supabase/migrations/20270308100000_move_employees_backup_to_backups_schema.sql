-- Move one ad-hoc backup table out of the public schema into the private `backups` schema, where the
-- other backup tables live (20260806160000). The rows are kept; undo with
--   ALTER TABLE backups.employees_backup_20261216_sa_hq SET SCHEMA public;
--
-- Why: the weekly production check of photo columns (scripts/check-orphan-photo-refs.mjs) reads every
-- public base table, so this copy's photo_url and google_form_name columns are reported each week as
-- photo references the nightly cleanup does not read. No app code, function, view or trigger uses the table.
--
-- IF EXISTS: the table exists only in production, so this does nothing on a replay from zero, and
-- nothing if it runs a second time.
ALTER TABLE IF EXISTS public.employees_backup_20261216_sa_hq SET SCHEMA backups;

-- Belt and braces, as in 20260806160000: SET SCHEMA keeps a table's grants, and the grant audit reads
-- only `public`. Schema-wide because REVOKE has no IF EXISTS and the table is absent on a replay.
REVOKE ALL ON ALL TABLES IN SCHEMA backups FROM PUBLIC, anon, authenticated;
