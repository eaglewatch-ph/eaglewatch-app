-- Btree index on employees.full_name to serve the masterlist ORDER BY full_name.
--
-- The employees masterlist (app/dashboard/admin/human-resources/employees/list)
-- and the CSV export both run `.order('full_name')` over
-- v_employees_with_effective_detachment (a passthrough of employees.full_name).
-- A GIN trigram index (idx_employees_full_name_trgm, migration 20260509150000)
-- already accelerates ILIKE '%X%' substring search but CANNOT serve an ORDER BY,
-- so today Postgres performs a full sort over ~11k rows on every paginated load
-- (~303 ms measured in the 2026-06-14 perf audit). A plain btree turns this into
-- a cheap index-ordered scan (~50 ms target).
--
-- No CONCURRENTLY: CI replays migrations via `supabase db reset` inside a single
-- transaction, where CREATE INDEX CONCURRENTLY is prohibited. The lock is short
-- (employees is ~11k rows; build is sub-second), consistent with every other
-- index migration in this tree (see 20260509120000_perf_sweep_fk_indexes.sql).
CREATE INDEX IF NOT EXISTS idx_employees_full_name_btree
  ON public.employees (full_name);
