-- Drop the dormant legacy training_modules.refresher_interval_months column.
-- Superseded by refresher_interval_value / refresher_interval_unit (PR1,
-- migration 20260619155229). Pre-flight on Singapore prod (rpsofnajoxtapqclvfyp)
-- confirmed: 0 of 13 rows non-null; no view / routine / pg_depend references;
-- no .ts/.tsx reads. The guard below aborts the drop if any non-null value
-- somehow exists at apply time, so a stale apply can never silently drop data.
DO $$
DECLARE n bigint;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'training_modules'
      AND column_name = 'refresher_interval_months'
  ) THEN
    SELECT count(refresher_interval_months) INTO n FROM public.training_modules;
    IF n > 0 THEN
      RAISE EXCEPTION 'Aborting drop: training_modules.refresher_interval_months has % non-null value(s)', n;
    END IF;
    ALTER TABLE public.training_modules DROP COLUMN refresher_interval_months;
    RAISE NOTICE 'Dropped training_modules.refresher_interval_months';
  ELSE
    RAISE NOTICE 'training_modules.refresher_interval_months already absent — no-op';
  END IF;
END $$;
