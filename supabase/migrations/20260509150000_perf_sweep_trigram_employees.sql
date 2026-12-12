-- Perf sweep — pg_trgm + GIN index on employees.full_name
--
-- The new EmployeePicker (commit 349fad6) uses `ilike '%X%'` substring
-- match on full_name. Btree indexes can't accelerate substring matches
-- (only prefix), so the picker was doing a full Seq Scan on the 10,895-
-- row employees table on every keystroke. EXPLAIN before this migration:
--
--   Limit  (cost=1186.74..1186.79 rows=20 width=55) (actual time=830.700..830.704 rows=20 loops=1)
--     Buffers: shared hit=1005
--     ...Seq Scan on employees... actual time=1.221..829.296 rows=1174 loops=1
--   Execution Time: 831.481 ms
--
-- That's ~830ms per keystroke. With pg_trgm + GIN it drops into single-
-- digit ms.
--
-- pg_trgm is a Supabase-supported extension; enabling here is safe.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- GIN trigram on full_name — accelerates `full_name ILIKE '%X%'`.
-- Works for 1-2 character searches too (the picker has a 2-char minimum
-- but trigram handles short queries by intersecting all matching trigrams).
CREATE INDEX IF NOT EXISTS idx_employees_full_name_trgm
  ON public.employees USING gin (full_name gin_trgm_ops);

-- guard_code uses prefix match (`ILIKE 'X%'`) in the picker. A regular
-- btree with text_pattern_ops makes that an Index Scan. Cheap to add.
CREATE INDEX IF NOT EXISTS idx_employees_guard_code_pattern
  ON public.employees (guard_code text_pattern_ops)
  WHERE guard_code IS NOT NULL;
