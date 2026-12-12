-- 20260520_021500_dar_restore_grants.sql
-- Reversal of the over-aggressive REVOKE in 20260520_021200_group_1_followups.sql.
-- Postgres requires BOTH a table-level GRANT AND an RLS policy to allow a write;
-- the previous REVOKE assumed "RLS is enough" — it isn't. Every other recent
-- write-enabled table in the codebase (guard_requests, guard_movement_reports,
-- sa_critical_incidents) grants INSERT/UPDATE/DELETE to authenticated AND relies
-- on RLS to gate per-row. Restoring that pattern here unblocks admin DAR writes.

GRANT INSERT, UPDATE, DELETE ON public.detachment_posts    TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.dar_status_codes    TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.dar_entries         TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.dar_relief_coverage TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.dar_handover_notes  TO authenticated;
