-- placement_matches: saved Placement Finder match snapshots for applicants (Map PR6 / E2).
-- One row per "save as applicant" action; stores the geocoded origin + the ranked-site
-- + screening result captured at save time. RLS pattern mirrors screening_criteria
-- (20260614015503_screening_criteria.sql): active-user read, admin-only write.

CREATE TABLE IF NOT EXISTS public.placement_matches (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  applicant_id      uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  -- Geocoded applicant location at save time (employees have no coords until E3).
  address_text      text,
  latitude          double precision,
  longitude         double precision,
  geocode_precision text,
  -- The ranked-site + screening result captured at save time.
  snapshot          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by        uuid REFERENCES auth.users(id),
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS placement_matches_applicant_idx
  ON public.placement_matches(applicant_id);

ALTER TABLE public.placement_matches ENABLE ROW LEVEL SECURITY;

-- post-2026-10-30 GRANT rule
GRANT SELECT, INSERT, UPDATE, DELETE ON public.placement_matches TO authenticated;
GRANT ALL ON public.placement_matches TO service_role;

-- read: any active user (HR consumers)
CREATE POLICY placement_matches_select ON public.placement_matches
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()));

-- write: admins only
CREATE POLICY placement_matches_insert ON public.placement_matches
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY placement_matches_update ON public.placement_matches
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY placement_matches_delete ON public.placement_matches
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));
