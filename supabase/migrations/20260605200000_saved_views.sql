-- 20260605200000_saved_views.sql
-- Server-backed Saved Views for the admin queue pages.
-- Personal + Shared views in one table; is_team_default marks the per-page
-- team default. Per-user default POINTER lives on dashboard_user_prefs.

CREATE TABLE public.saved_views (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_key        text NOT NULL,
  name            text NOT NULL,
  query           text NOT NULL DEFAULT '',
  scope           text NOT NULL CHECK (scope IN ('personal','shared')),
  owner_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  is_team_default boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX saved_views_page_scope_idx ON public.saved_views (page_key, scope);
CREATE INDEX saved_views_owner_idx ON public.saved_views (owner_id);
-- At most one team default per page:
CREATE UNIQUE INDEX saved_views_one_team_default
  ON public.saved_views (page_key) WHERE is_team_default;

ALTER TABLE public.saved_views ENABLE ROW LEVEL SECURITY;

-- Read: your own (any scope) plus every shared view, active accounts only.
CREATE POLICY saved_views_select ON public.saved_views FOR SELECT TO authenticated
  USING (public.is_active_user() AND (scope = 'shared' OR owner_id = (SELECT auth.uid())));

-- Direct writes via the authenticated client are limited to your OWN PERSONAL
-- rows. Shared/governance writes go through service-role server actions
-- (service_role bypasses RLS), so they are not constrained by this policy.
CREATE POLICY saved_views_write_own_personal ON public.saved_views FOR ALL TO authenticated
  USING (public.is_active_user() AND owner_id = (SELECT auth.uid()) AND scope = 'personal')
  WITH CHECK (public.is_active_user() AND owner_id = (SELECT auth.uid()) AND scope = 'personal');

GRANT SELECT, INSERT, UPDATE, DELETE ON public.saved_views TO authenticated;
GRANT ALL ON public.saved_views TO service_role;

-- Per-user default pointer: { "<page_key>": "<saved_view_id>" }.
ALTER TABLE public.dashboard_user_prefs
  ADD COLUMN IF NOT EXISTS default_view_ids jsonb NOT NULL DEFAULT '{}'::jsonb;
