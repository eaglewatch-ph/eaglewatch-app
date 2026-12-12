-- Widen employee_employment_episodes.source with 'backfill_201': a prior-code
-- marker (source='legacy_array', dateless by design) that HR has dated from the
-- guard's paper 201 file via the backfill worklist. The flip OUT of
-- 'legacy_array' is deliberate: the "markers stay dateless" doctrine
-- (2026-07-27 episode-date-integrity spec §1.3) remains literally true, and
-- every consumer that special-cases legacy_array (episode-missing-date rule,
-- backfill triggers) keeps ignoring exactly the rows it should.
ALTER TABLE public.employee_employment_episodes
  DROP CONSTRAINT employee_employment_episodes_source_check;
ALTER TABLE public.employee_employment_episodes
  ADD CONSTRAINT employee_employment_episodes_source_check
  CHECK (source = ANY (ARRAY[
    'movement'::text, 'xls_import'::text, 'manual'::text,
    'legacy_array'::text, 'backfill_201'::text
  ]));
