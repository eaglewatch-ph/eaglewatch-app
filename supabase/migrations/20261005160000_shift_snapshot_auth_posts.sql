-- Authorized-guard counts per daily shift-mix snapshot (owner-approved 2026-10-05).
-- `total_posts` counts STORE-SHIFTS; these count authorized GUARDS
-- (Σ authDayToday / authNightToday from the IDOF ledger) so Planet Sports'
-- "Authorized posts" tile and McDonald's authorized headcount gain history.
-- Nullable on purpose: rows stamped before this migration stay NULL ("no data"),
-- never back-filled or relabelled. Existing table → existing RLS/grants cover
-- the new columns; no new table, sequence or function.
ALTER TABLE public.mcdo_shift_snapshots
  ADD COLUMN IF NOT EXISTS auth_day_posts integer,
  ADD COLUMN IF NOT EXISTS auth_night_posts integer,
  ADD COLUMN IF NOT EXISTS auth_posts integer;

COMMENT ON COLUMN public.mcdo_shift_snapshots.auth_posts IS
  'Authorized guards (day + night) on snapshot_date; NULL before 2026-10-05.';
COMMENT ON COLUMN public.mcdo_shift_snapshots.auth_day_posts IS
  'Authorized day guards on snapshot_date; NULL before 2026-10-05.';
COMMENT ON COLUMN public.mcdo_shift_snapshots.auth_night_posts IS
  'Authorized night guards on snapshot_date; NULL before 2026-10-05.';
