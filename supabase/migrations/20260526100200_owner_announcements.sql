-- 20260526100200_owner_announcements.sql
-- Owner-broadcast banner for the admin dashboard (V3 Tier 0).
-- Only one active announcement at a time (enforced by partial unique index).

CREATE TABLE public.owner_announcements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  active      boolean NOT NULL DEFAULT true
);

CREATE UNIQUE INDEX owner_announcements_one_active
  ON public.owner_announcements (active) WHERE active = true;

ALTER TABLE public.owner_announcements ENABLE ROW LEVEL SECURITY;

CREATE POLICY owner_announcements_read_admin
  ON public.owner_announcements FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']::text[]);

CREATE POLICY owner_announcements_write_super_admin
  ON public.owner_announcements FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['super_admin']::text[])
  WITH CHECK (true);

GRANT SELECT ON public.owner_announcements TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.owner_announcements TO authenticated;
