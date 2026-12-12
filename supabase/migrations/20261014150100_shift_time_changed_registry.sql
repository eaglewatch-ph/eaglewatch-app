-- In-app notice for admins when an SA changes a detachment's day/night shift time (saveDutyShift, SA branch).
-- Registry row only: admin_notifications.type is free text and notifyAdmins() falls back to enabled/in-app when a kind
-- is unregistered, so the code works before this lands; the row adds the Settings toggle and the email audience.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'detachment.shift_time_changed', 'SA changed a detachment shift time',
   'A Security Assistant saved new day or night duty-shift times for a detachment. Review it under Clients → Shift-time changes.',
   'Deployment', 'low', false, true, array['in_app'], false,
   '[{"t":"class_admin","c":"operations"},{"t":"class_manager","c":"operations"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true, '2026-10-14')
on conflict (source, key) do nothing;
