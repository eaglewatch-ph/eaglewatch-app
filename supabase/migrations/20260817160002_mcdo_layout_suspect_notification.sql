-- One notification_registry kind for "an org-chart tab's columns had shifted, so
-- we skipped it". Audience matches mcdo_import.column_dropped — same surface,
-- same people, and the same resolution: fix the export template at source.
-- No new tables, so no GRANT/RLS needed.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','mcdo_import.layout_suspect','Org chart tab skipped (columns shifted)',
   'Fires when a committed McDonald''s org-chart import skipped a tab whose columns no longer line up — usually a column inserted into the export template. The tab''s stores were not imported and were not closed.',
   'Clients & Detachments','high',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"clients"},{"t":"class_manager","c":"clients"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-08-17')
on conflict (source, key) do nothing;
