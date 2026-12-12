-- 20260915100200_post_proposal_notifications.sql
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
VALUES
  ('admin', 'post_proposal_filed', 'Post table proposal awaiting approval',
   'A supervisor (or admin) submitted a detachment post table for approval. Review it under Management → Post Proposals.',
   'DAR & Coverage', 'medium', true, true, '{in_app}', false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"}]', '2026-09-15', true),
  ('supervisor', 'post_proposal_reviewed', 'Your post table proposal was reviewed',
   'Approved proposals are now the live post table; a rejected one carries the reason and can be re-opened from a copy.',
   'DAR & Coverage', 'medium', false, true, '{in_app}', false,
   '[{"t":"filer"}]', '2026-09-15', true)
ON CONFLICT (source, key) DO NOTHING;
