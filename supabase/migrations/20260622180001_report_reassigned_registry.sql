-- Admin notification kind for report reassignment (UIR + Critical Incident).
-- Fired by notifyAdmins() inside reassignUirs / reassignIncidents when the
-- update count > 0. Audience: the TARGET detachment's supervisor (the gaining
-- SA's side that now owns the report) + deployment admins for awareness.
-- route_via_registry:false — notifyAdmins resolves the audience from the
-- AudienceContext.detachmentId (legacy + registry hybrid, same as DAR kinds).
-- Does NOT touch the guard-requests NOTIFICATION_KINDS/recipientsForEvent matrix
-- (precedent: manhour.idof_hours_drift_digest, website.lead_assigned).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','report.reassigned','Report reassigned to another detachment',
   'Fired when an admin reassigns one or more UIRs or Critical Incidents to a different detachment.',
   'Reports & Incidents','medium',false,true,array['in_app'],false,
   '[{"t":"detachment_supervisor"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   false,'2026-06-22')
on conflict (source, key) do nothing;
