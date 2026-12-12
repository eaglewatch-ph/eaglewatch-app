-- 20260726140000_experience_milestone_nudge_registry.sql
-- Registry row for the monthly loyalty-award milestone nudge cron
-- (app/api/cron/experience-milestone-nudge). Fires on the 1st of each month;
-- checks whether last month's 1/5/10-yr milestone anniversaries were actually
-- actioned (lib/experience/milestone-nudge.ts) and escalates to the admin
-- inbox + email only when the un-actioned count is > 0 — a clean month stays
-- silent. Mirrors the experience.drain_alert row (20260723120000), including
-- the HR class_manager audience addition made there in review.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'experience.milestone_nudge',
   'Loyalty-award milestone nudge',
   'Monthly check: last month''s 1/5/10-yr service anniversaries still un-actioned in the Awards worklist.',
   'Manpower & Manhour', 'medium', true, true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"owner"},{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"}]'::jsonb,
   true, '2026-07-26')
on conflict (source, key) do nothing;
