-- 201 Medical digest (PR3) — notification registry seeds.
--
-- Two kinds, both inert until the weekly cron
-- (/api/cron/medical-docs-digest) starts calling them, so this migration is
-- safe to land ahead of the code deploy:
--
--  1. admin/document.medical_digest — the Monday "state of the medical world"
--     rollup for the medical officer + owner. email_digest_cadence='weekly'
--     matches the cron's own cadence; unlike document.expiry_digest this
--     digest recomputes world-state every run, so holding a week drops no
--     content and 'daily' is merely pointless rather than lossy.
--
--  2. supervisor/document.clinic_month — the month-end "your guards are due
--     next month" heads-up, fired from the same cron on the last run of each
--     month, per detachment.
--
-- Pure seed, no tables created -> no GRANTs needed. `on conflict do nothing`
-- keeps it replay-safe, and there is no data-repair assertion, so the e2e
-- migration replay from zero is unaffected (lint:replay clean).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, email_digest_cadence, added_on)
values
  ('admin','document.medical_digest',
   'Medical 201 digest (APE / Chest PA)',
   'Weekly rollup of the medical 201 picture: overdue and upcoming APE / Chest PA renewals per type, the heaviest detachments, the renewal-review queue, and links to the clinic-batch printouts.',
   'Deployment','medium',true,true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"class_admin","c":"medical"},{"t":"owner"}]'::jsonb,
   false, 'weekly', '2026-08-06'),
  ('supervisor','document.clinic_month',
   'Your guards'' clinic month (APE / Chest PA)',
   'Once-a-month heads-up, sent at the end of the preceding month, listing the guards at your detachment whose APE or Chest PA falls due next month.',
   'Deployment','medium',true,true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   true, null, '2026-08-06')
on conflict (source, key) do nothing;
