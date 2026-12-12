-- 20261222100100_mcdo_drop_settings_mapping_version.sql
-- #2248: drop the frozen mcdo_form_settings.mapping_version. Since 20261210100000 the mapping version lives in mcdo_mapping_state (one row); the old column
-- was kept, frozen by a trigger, only so the previous app build and the #2223 rollback still had something to read. Nothing reads or writes it any more
-- (every function body since 20261210100000 / 20261216110000 reads mcdo_mapping_state; the application loads the version from mcdo_mapping_state), and
-- #2223's app deploy has been live since 2026-11-17 (split rule a: schema change on a different day than its code).
-- Drops, in order: the freeze trigger, its function, the column (its DEPRECATED column comment goes with it). mcdo_mapping_state and
-- uir_mcdo_sends.mapping_version / uir_mcdo_attempts.mapping_version are NOT touched (both are live).
-- After this the #2223 rollback (docs/runbooks/2026-12-10-mcdo-lock-order-rollback.sql) can no longer run: it re-syncs this column. It refuses up front.
-- Bounded wait: the settings table is a one-row singleton the sender touches every run, and DROP COLUMN takes ACCESS EXCLUSIVE on it.

set local lock_timeout = '5s';

-- The three DROPs sit inside one DO block on purpose: the Supabase MCP asks a confirmation for a top-level DROP that never reaches the owner (it expires),
-- and the live-db guard applies only this exact file, so the wrap lives here (owner OK 2026-11-20). Same statements, same order, same transaction.
do $$
begin
  drop trigger if exists mcdo_settings_mapping_version_frozen on public.mcdo_form_settings;
  drop function if exists public.mcdo_settings_mapping_version_frozen();
  alter table public.mcdo_form_settings drop column if exists mapping_version;
end
$$;
