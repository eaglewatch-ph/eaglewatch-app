-- Accent-insensitive employee name search.
--
-- Filipino surnames frequently carry ñ (Niño, [name removed], [name removed]…) — 267 of ~11k
-- rows. searchEmployees filtered the RAW full_name, so a query typed without
-- the diacritic ("[name removed]") missed the accented row, and a query WITH it missed
-- a plainly-stored row. Add a generated, accent-folded mirror column + trigram
-- index and point the name search at it for symmetric matching.

CREATE EXTENSION IF NOT EXISTS unaccent;

-- unaccent() is STABLE (it depends on a named dictionary), so it can't be used
-- directly in an index/generated-column expression. Pinning the dictionary
-- yields an IMMUTABLE wrapper that IS indexable — the standard Postgres trick.
CREATE OR REPLACE FUNCTION public.f_unaccent(text)
RETURNS text
LANGUAGE sql
IMMUTABLE PARALLEL SAFE STRICT
AS $func$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $func$;

-- Generated, accent-folded mirror of full_name (e.g. "[name removed], " →
-- "[name removed], "). STORED so the trigram index can sit on it.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS full_name_unaccent text
  GENERATED ALWAYS AS (public.f_unaccent(full_name)) STORED;

-- Trigram GIN index for substring ILIKE on the folded column — mirrors
-- idx_employees_full_name_trgm so the accent-insensitive name path stays
-- index-backed (no Seq Scan).
CREATE INDEX IF NOT EXISTS idx_employees_full_name_unaccent_trgm
  ON public.employees USING gin (full_name_unaccent gin_trgm_ops);
