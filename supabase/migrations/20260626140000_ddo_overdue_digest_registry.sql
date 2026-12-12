-- DDO automation (PR E): admin "overdue" digest notification kind + autogen settings seed.
-- No new table. Registry INSERT + app_settings defaults (cron reads these before any save).

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','ddo.overdue_digest','DDO overdue digest',
   'Cutoff-day summary of active detachments still missing this month''s Duty Detail Order.',
   'Deployment','high',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"materials"},{"t":"class_manager","c":"materials"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-06-26')
on conflict (source, key) do nothing;

-- Autogen settings (default OFF, day 1). Defaults also live in TS (getDdoAutogenSettings);
-- seeding makes the rows present so the Settings form shows explicit values.
insert into public.app_settings (key, value) values
  ('ddo_autogen_enabled','false'),
  ('ddo_autogen_day','1'),
  ('ddo.overdue_digest.last_fired_date',''),
  ('ddo.autogen.last_run_date','')
on conflict (key) do nothing;
