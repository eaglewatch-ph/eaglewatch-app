-- user_preferences: per-user, app-wide display preferences (self-service).
-- Leaves dashboard_user_prefs + user_notification_preferences untouched.
CREATE TABLE public.user_preferences (
  user_id              uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  default_landing_path text,
  table_density        text NOT NULL DEFAULT 'comfortable'
                         CHECK (table_density IN ('comfortable','compact')),
  theme                text NOT NULL DEFAULT 'system'
                         CHECK (theme IN ('system','light','dark')),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;

-- Self-service: a user may read/write only their own row. Hardened with
-- is_active_user() (matches the post-#160 RLS pattern; see saved_views).
CREATE POLICY user_preferences_self_all
  ON public.user_preferences FOR ALL TO authenticated
  USING (public.is_active_user() AND user_id = (SELECT auth.uid()))
  WITH CHECK (public.is_active_user() AND user_id = (SELECT auth.uid()));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_preferences TO authenticated;
GRANT ALL ON public.user_preferences TO service_role;

-- updated_at touch trigger (plain trigger fn; pinned search_path per advisor 0011).
CREATE OR REPLACE FUNCTION public.user_preferences_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS user_preferences_touch_updated_at_trg ON public.user_preferences;
CREATE TRIGGER user_preferences_touch_updated_at_trg
  BEFORE UPDATE ON public.user_preferences
  FOR EACH ROW EXECUTE FUNCTION public.user_preferences_touch_updated_at();
