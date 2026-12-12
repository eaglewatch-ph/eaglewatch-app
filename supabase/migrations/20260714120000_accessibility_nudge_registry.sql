-- 2 notification_registry seed rows for the accessibility overdue nudge
-- (management-reorg PR4, rev 2). No tables, no columns.
-- personal:  email + in-app reminder to the overdue guard (deep-links /accessibility/new).
-- supervisor: grouped per-detachment digest, route_via_registry=true so a cron
--             (no user session) resolves supervisors via service-role resolveAudience
--             (AWOL-flip precedent: 20260606210500_seed_awol_unverified_flip_registry.sql).
-- Rows already live from rev-1 → DO UPDATE corrects them.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal','accessibility_overdue_nudge',
   'Accessibility report overdue',
   'Reminder to a user whose 15-day accessibility profile confirmation is overdue. Email is the only channel that reaches a locked-out guard.',
   'Deployment','low',true,true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"subject_guard"}]'::jsonb, false, '2026-07-14'),
  ('supervisor','accessibility.overdue_digest',
   'Guards overdue on accessibility reports',
   'Grouped digest to a detachment''s supervisors (and deployment admins/managers) when overdue guards are nudged — one notification per detachment listing the guards.',
   'Deployment','low',true,true,
   ARRAY['in_app']::text[], true,
   '[{"t":"detachment_supervisor"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true, '2026-07-14')
on conflict (source, key) do update set
  label = excluded.label,
  description = excluded.description,
  topic = excluded.topic,
  severity = excluded.severity,
  action_required = excluded.action_required,
  enabled = excluded.enabled,
  channels = excluded.channels,
  mandatory = excluded.mandatory,
  audience = excluded.audience,
  route_via_registry = excluded.route_via_registry;
