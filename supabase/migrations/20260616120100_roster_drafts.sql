-- PR6d (E4): saved New-Client Roster Builder drafts. One row per saved shortlist
-- for a detachment. RLS mirrors placement_matches (20260614120000): active-user
-- read, admin-only write. Deviation from placement_matches: created_by references
-- profiles(id) (HR-file convention) rather than auth.users(id).
CREATE TABLE IF NOT EXISTS public.roster_drafts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id   uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  name            text NOT NULL,
  transfer_mode   text NOT NULL DEFAULT 'surplus' CHECK (transfer_mode IN ('surplus','any')),
  target_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  candidates      jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by      uuid REFERENCES public.profiles(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS roster_drafts_detachment_idx
  ON public.roster_drafts(detachment_id, updated_at DESC);

ALTER TABLE public.roster_drafts ENABLE ROW LEVEL SECURITY;

-- post-2026-10-30 GRANT rule
GRANT SELECT, INSERT, UPDATE, DELETE ON public.roster_drafts TO authenticated;
GRANT ALL ON public.roster_drafts TO service_role;

-- read: any active user
CREATE POLICY roster_drafts_select ON public.roster_drafts
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()));

-- write: admins only
CREATE POLICY roster_drafts_insert ON public.roster_drafts
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY roster_drafts_update ON public.roster_drafts
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY roster_drafts_delete ON public.roster_drafts
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin']::text[])));
