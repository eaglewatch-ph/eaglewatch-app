-- 20260521000150_allowance_tiers_fix.sql
-- Corrects two defects in 20260521000100_allowance_tiers.sql:
--   1. Admin RLS predicate used wrong pattern (auth.jwt() role check).
--      Replaced with the project-standard profiles.roles @> ARRAY['admin'].
--   2. Partial unique index on (version) WHERE effective_to IS NULL
--      incorrectly rejected multi-threshold rows for the same open version.
--      Replaced with a constraint trigger that rejects only when a *different*
--      version already has open rows.
-- Plus tightens amount/per_guard_addl to numeric(10,2) for consistency with
-- other currency columns in the schema.

-- 1. Fix admin RLS predicate
DROP POLICY IF EXISTS "allowance_tiers: admin write" ON public.allowance_tiers;
CREATE POLICY "allowance_tiers: admin write"
  ON public.allowance_tiers FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'::text])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'::text]);

-- 2. Drop broken unique partial index
DROP INDEX IF EXISTS public.uniq_allowance_tiers_open_version;

-- Replace with a constraint trigger
CREATE OR REPLACE FUNCTION public.tg_enforce_single_open_tier_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.effective_to IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.allowance_tiers
      WHERE effective_to IS NULL AND version <> NEW.version
    ) THEN
      RAISE EXCEPTION 'Only one open-ended version of allowance_tiers may exist at a time (offending version=%, existing open version exists)', NEW.version
        USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_single_open_tier_version ON public.allowance_tiers;
CREATE TRIGGER trg_single_open_tier_version
BEFORE INSERT OR UPDATE ON public.allowance_tiers
FOR EACH ROW EXECUTE FUNCTION public.tg_enforce_single_open_tier_version();

-- 3. Tighten numeric precision to match other currency columns
ALTER TABLE public.allowance_tiers
  ALTER COLUMN amount         TYPE numeric(10,2),
  ALTER COLUMN per_guard_addl TYPE numeric(10,2);
