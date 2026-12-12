-- One notification_registry kind for "the org chart arrived without a column".
-- Audience copied verbatim from mcdo_import.reminder_due (20260701120000) —
-- same people, same surface. No new tables, so no GRANT/RLS needed.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','mcdo_import.column_dropped','Org chart import missing a column',
   'Fires when a committed McDonald''s org-chart import did not carry one of the contact columns. Nothing is blanked — the existing values are kept — but the column has to be restored in the export template at source.',
   'Clients & Detachments','medium',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"clients"},{"t":"class_manager","c":"clients"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-08-17')
on conflict (source, key) do nothing;
