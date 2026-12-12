-- 20261107130000_drop_sp_last_inspected_by_store.sql
--
-- Drops public.sp_last_inspected_by_store(text, uuid, uuid, uuid, timestamptz, timestamptz), added by
-- 20261106120000_sp_visit_rollups_kpi_soundoff.sql. Nothing calls it: no app, lib, component or script code, no generated type, and on
-- prod no function, view or cron job depends on it. (The sibling sp_inspection_monthly_scores from the same migration stays.)
-- No CASCADE: if anything did depend on it, this statement must fail rather than drop that too. A dropped function has no grants to keep.
--
-- CORRECTION to an applied migration (20261107100000 is already on prod, so it is NOT edited here):
-- 20261107100000_soundoff_kpi_starts_vs_posts.sql says the old KPI values ran 175-198%; they actually ran 140-200%.
--
-- Rollback: re-create it from 20261106120000_sp_visit_rollups_kpi_soundoff.sql (the CREATE OR REPLACE FUNCTION, then its
--   REVOKE ALL ... FROM PUBLIC, anon and GRANT EXECUTE ... TO authenticated, service_role).

DROP FUNCTION IF EXISTS public.sp_last_inspected_by_store(text, uuid, uuid, uuid, timestamptz, timestamptz);
