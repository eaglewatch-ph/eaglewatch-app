-- Registers the personal notification kind fired when a REJECTED 201
-- renewal submission is reopened (returned to 'pending') by an admin —
-- see reopenRenewal in app/dashboard/admin/deployment/expiring-files/
-- renewals/actions.ts. Mirrors the shape of the 'doc201_renewal.self_decided'
-- row seeded in 20260805150000_guard_self_service.sql: personal source,
-- in_app only (no email — this is a low-urgency FYI, not something the guard
-- has to act on), mandatory (not user-toggleable, same as self_decided), and
-- an empty audience array because personal notifications are inserted
-- directly (recipient_id per row) rather than resolved via the registry
-- audience matcher.
--
-- Kept as its OWN kind rather than a third outcome on self_decided: a reopen
-- is not a decision (approve/reject/withdrawn), and its copy needs to say
-- plainly that no new photo is needed — see lib/doc201/renewal-notify.ts
-- notifyGuardRenewalReopened.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal','doc201_renewal.reopened','Your 201 renewal was reopened',
   'Notice to the guard when their own rejected 201 renewal submission is reopened for review by an admin — the earlier rejection was undone and no new photo is needed.',
   'Deployment','medium',false,true,array['in_app'],true,
   '[]'::jsonb,false,'2026-09-11')
on conflict (source, key) do nothing;
