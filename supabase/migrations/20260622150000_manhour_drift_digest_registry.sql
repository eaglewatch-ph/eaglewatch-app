-- Admin "drift digest" notification kind (weekly, change-gated) + its fingerprint
-- cursor. Registry-driven admin kind (precedent: website.leads_digest) — does
-- NOT touch the guard-requests NOTIFICATION_KINDS/recipientsForEvent matrix.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','manhour.idof_hours_drift_digest','Duty window ↔ IDOF drift digest',
   'Weekly summary of detachments whose duty-window length disagrees with the authorized IDOF hours.',
   'Manpower & Manhour','medium',false,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"manhour"}]'::jsonb,
   true,'2026-06-22')
on conflict (source, key) do nothing;

insert into public.app_settings (key, value)
  values ('manhour.drift_digest.last_fingerprint','')
on conflict (key) do nothing;
