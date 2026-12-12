-- 20260604_181500_notification_registry.sql
-- Source of truth for every notification: metadata + routing config. Read by
-- the Settings page (admins) and by the dispatchers at send time (PR3).
CREATE TABLE IF NOT EXISTS public.notification_registry (
  source           text  NOT NULL CHECK (source IN ('admin','personal','supervisor')),
  key              text  NOT NULL,                    -- the type/kind string
  label            text  NOT NULL,
  description      text  NOT NULL DEFAULT '',
  topic            text  NOT NULL,
  severity         text  NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  action_required  boolean NOT NULL DEFAULT false,
  enabled          boolean NOT NULL DEFAULT true,
  channels         text[]  NOT NULL DEFAULT '{in_app}',     -- subset of {in_app,email}
  mandatory        boolean NOT NULL DEFAULT true,           -- false = user can mute
  audience         jsonb   NOT NULL DEFAULT '[]'::jsonb,     -- AudienceTarget[]
  added_on         date,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, key)
);

ALTER TABLE public.notification_registry ENABLE ROW LEVEL SECURITY;

-- Admins may read; only super_admin / department_manager may edit. Inserts/
-- deletes are service-role only (seed migrations + future tooling).
CREATE POLICY notification_registry_select ON public.notification_registry
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.profiles p
                 WHERE p.id = auth.uid() AND p.roles @> ARRAY['admin']));

CREATE POLICY notification_registry_update ON public.notification_registry
  FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.profiles p
                 WHERE p.id = auth.uid()
                   AND (p.roles @> ARRAY['super_admin'] OR p.roles @> ARRAY['department_manager'])))
  WITH CHECK (EXISTS (SELECT 1 FROM public.profiles p
                 WHERE p.id = auth.uid()
                   AND (p.roles @> ARRAY['super_admin'] OR p.roles @> ARRAY['department_manager'])));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.notification_registry TO authenticated;
GRANT ALL ON public.notification_registry TO service_role;
