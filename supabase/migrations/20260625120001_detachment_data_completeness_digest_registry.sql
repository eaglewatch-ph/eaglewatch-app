-- Admin "data-completeness digest" notification kind (weekly, change-gated) +
-- its fingerprint cursor. Registry-driven admin kind (precedent:
-- manhour.idof_hours_drift_digest) — does NOT touch the guard-requests
-- NOTIFICATION_KINDS/recipientsForEvent matrix.
--
-- Audience note: class_admin target omitted because 'clients' is an
-- AdminSection key, not an AdminClassification — it resolves to nobody.
-- Audience is owner + department_manager_global (same as drift digest baseline).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','detachment.data_completeness_digest','Detachment data-completeness digest',
   'Weekly summary of active detachments still missing required data (recipients, contact, address, coordinates, IDOF).',
   'Clients & Detachments','medium',false,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,
   true,'2026-06-25')
on conflict (source, key) do nothing;

insert into public.app_settings (key, value)
  values ('detachment.data_completeness_digest.last_fingerprint','')
on conflict (key) do nothing;
