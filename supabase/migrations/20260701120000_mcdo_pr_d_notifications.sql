-- PR D: McDo importer notifications & lifecycle.
-- 3 notification_registry kinds + 3 app_settings seeds for the quarterly-reminder
-- cron. No new tables -> no GRANT/RLS needed (inherits notification_registry /
-- app_settings policies). Apostrophes in text are SQL-escaped as ''.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','mcdo_import.reminder_due','McDonald''s org chart import due',
   'Quarterly nudge when the newest committed McDonald''s org-chart import is older than the configured staleness threshold.',
   'Clients & Detachments','medium',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"clients"},{"t":"class_manager","c":"clients"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-07-01'),
  ('supervisor','mcdo_import.contact_changed','Store contact updated',
   'Notifies the SA on a store''s linked detachment when a quarterly import changes the store''s RGM/OM/OC contact details.',
   'Clients & Detachments','low',false,true,array['in_app'],false,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   false,'2026-07-01'),
  ('admin','mcdo_store.closed_needs_offboarding','Closed store with active guards',
   'Fires when a quarterly import closes a store whose linked detachment still has active guards needing reassignment or offboarding.',
   'Clients & Detachments','high',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-07-01')
on conflict (source, key) do nothing;

insert into public.app_settings (key, value) values
  ('mcdo.import_reminder.stale_days','90'),
  ('mcdo.import_reminder.renudge_days','14'),
  ('mcdo.import_reminder.last_nudge_date','')
on conflict (key) do nothing;
