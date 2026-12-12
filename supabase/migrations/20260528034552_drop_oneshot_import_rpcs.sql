-- Cleanup: drop the one-shot import helper RPCs from the May 27/28 roster reseed.
-- These were used by:
--   - scripts/reseed_employees_from_xls_2026_05_28.py
--   - scripts/resolve_skipped_conflicts_2026_05_28.py
-- and are no longer needed. The roster is fully imported and the typo-pairs
-- are linked. If we need to re-run a reseed later, re-apply the original
-- migrations at:
--   - supabase/migrations/20260527164224_reseed_employees_rpc.sql
--   - supabase/migrations/20260527170247_link_typo_pair_rpc.sql
--
-- The episode-lifecycle triggers (_episode_lifecycle_on_status_change,
-- _episode_code_sync, _episode_open_on_insert,
-- _sync_previous_guard_codes_from_episodes) are PRODUCTION and stay.

DROP FUNCTION IF EXISTS public._reseed_employees_run(jsonb);
DROP FUNCTION IF EXISTS public._link_typo_pair(text, text);
