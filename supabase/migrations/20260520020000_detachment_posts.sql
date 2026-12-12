-- 20260520_020000_detachment_posts.sql
-- Named physical posts per detachment. Inoza Tower has 9 fixed posts;
-- Eton has roving sub-tenants. Distinct from idof_entries (authorized headcount).

CREATE TABLE public.detachment_posts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  post_code     text NOT NULL,                       -- short label, e.g. "P1", "LOBBY"
  post_name     text NOT NULL,                       -- display name, e.g. "Main Lobby"
  display_order int NOT NULL DEFAULT 0,
  shift_filter  text CHECK (shift_filter IS NULL OR shift_filter IN ('DS','NS','BOTH'))
                  DEFAULT 'BOTH',
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, post_code)
);

CREATE INDEX detachment_posts_detachment_idx
  ON public.detachment_posts (detachment_id, display_order)
  WHERE is_active;

ALTER TABLE public.detachment_posts ENABLE ROW LEVEL SECURITY;

-- Read: any authenticated user (tightened in Group 10 once role helpers are in scope).
CREATE POLICY detachment_posts_select_scoped
  ON public.detachment_posts FOR SELECT TO authenticated
  USING (true);

-- Write: admin only.
CREATE POLICY detachment_posts_admin_all
  ON public.detachment_posts FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

GRANT SELECT ON public.detachment_posts TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.detachment_posts TO authenticated;
