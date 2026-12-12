-- Admin notification kind for supervisor-raised DDO regeneration requests (PR B).
-- Fired by notifyAdmins() inside requestDdoRegen when a supervisor flags a stale
-- DDO. Audience: Materials + Deployment admins/managers. route_via_registry:false
-- (legacy+registry hybrid, same as report.reassigned / DAR kinds). This is an ADMIN
-- registry kind only — it does NOT touch the guard-requests NOTIFICATION_KINDS matrix.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','ddo.regen_request','DDO regeneration requested',
   'Fired when a supervisor flags that a detachment''s roster changed and requests a fresh Duty Detail Order.',
   'Deployment','medium',true,true,array['in_app'],false,
   '[{"t":"class_admin","c":"materials"},{"t":"class_manager","c":"materials"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   false,'2026-06-26')
on conflict (source, key) do nothing;
