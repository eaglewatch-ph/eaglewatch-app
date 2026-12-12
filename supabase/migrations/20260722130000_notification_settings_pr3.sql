-- Notification Settings PR3 (spec 2026-07-22):
-- 1) disabled_at on notification_registry (for the "disabled >30 days" anomaly),
--    backfilled from audit_log where a disable event was recorded, else updated_at.
-- 2) Website Leads onto the registry: audiences seeded to exact parity with the
--    env-list defaults in lib/website-leads/recipients.ts, route_via_registry ON.
--    website.leads_digest is deliberately NOT flipped — it stays a pure
--    enable/channels switch (flipping it with an empty audience would trip the
--    notification-misconfig anomaly); digest recipients borrow the instant
--    kinds' audiences per funnel.
-- 3) website.lead_assigned routed via the new `assignee` contextual target.

ALTER TABLE public.notification_registry
  ADD COLUMN IF NOT EXISTS disabled_at timestamptz;

UPDATE public.notification_registry nr
SET disabled_at = COALESCE(
  (SELECT max(al.created_at) FROM public.audit_log al
   WHERE al.resource_type = 'notification_registry'
     AND al.resource_id = nr.source || ':' || nr.key
     AND al.metadata->'patch'->>'enabled' = 'false'),
  nr.updated_at)
WHERE nr.enabled = false AND nr.disabled_at IS NULL;

UPDATE public.notification_registry SET
  audience = '[{"t":"owner"},{"t":"external_emails","emails":["eaglewatch9002@eaglewatch.ph"]}]'::jsonb,
  route_via_registry = true,
  updated_at = now()
WHERE source = 'admin' AND key = 'website.new_inquiry';

UPDATE public.notification_registry SET
  audience = '[{"t":"specific_users","ids":["a30e5ab9-7938-49bf-8f48-ecf0b9fb1713"]}]'::jsonb,
  route_via_registry = true,
  updated_at = now()
WHERE source = 'admin' AND key = 'website.new_application';

UPDATE public.notification_registry SET
  description = trim(description || ' Digest recipients follow the New Inquiry / New Application audiences per funnel.'),
  updated_at = now()
WHERE source = 'admin' AND key = 'website.leads_digest';

UPDATE public.notification_registry SET
  audience = '[{"t":"assignee"}]'::jsonb,
  route_via_registry = true,
  updated_at = now()
WHERE source = 'personal' AND key = 'website.lead_assigned';
