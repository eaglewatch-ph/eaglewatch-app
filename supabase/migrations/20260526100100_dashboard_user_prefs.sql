-- 20260526100100_dashboard_user_prefs.sql
-- Per-user preferences for the admin dashboard surface (V3).
-- jsonb for section_state to allow flexible per-section keys without ALTER TABLE.

CREATE TABLE public.dashboard_user_prefs (
  user_id                    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  section_state              jsonb NOT NULL DEFAULT '{}'::jsonb,
  inbox_last_seen_at         timestamptz,
  inbox_priority_filter      text NOT NULL DEFAULT 'all',
  announcement_dismissed_id  uuid,
  pinned_cards               text[] NOT NULL DEFAULT '{}',
  hidden_cards               text[] NOT NULL DEFAULT '{}',
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.dashboard_user_prefs ENABLE ROW LEVEL SECURITY;

CREATE POLICY dashboard_user_prefs_self_all
  ON public.dashboard_user_prefs FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.dashboard_user_prefs TO authenticated;
