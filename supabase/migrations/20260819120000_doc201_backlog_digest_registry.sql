-- 201 standing-backlog digest — one new supervisor notification kind.
--
-- Why this kind exists (2026-08-18 adoption audit of the renewal queue):
-- the daily document reminder sweep detects TIER CROSSINGS. crossedReminderTiers
-- fires a document's "expired" tier (-1) exactly once and stamps it into
-- employee_document_records.reminded_thresholds forever. Combined with the
-- July 2026 email-flood incident, which bulk-stamped every live record to stop
-- the flood, 6,011 of 6,012 expired documents on active staff had already
-- burned their one and only alert — exactly ONE document in the company was
-- still capable of nudging anybody. The daily digest therefore only ever
-- announces the ~150-250 documents that newly lapse around each import, and
-- the 6,000-document standing backlog is silent by construction. A supervisor
-- at a site with 601 dead documents is told nothing.
--
-- This kind is the structural fix: a weekly per-detachment STANDING PICTURE,
-- independent of tier-crossing, with no ledger of its own (the cron's Monday
-- schedule is the whole cadence). Same relationship the weekly Guard Fatigue
-- supervisor digest has to its daily admin alert.
--
-- No schema change — one registry row.

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('supervisor', 'doc201.expired_backlog_digest',
   '201 expired-backlog digest (your detachment)',
   'Weekly Monday list of the 201 documents already expired at your detachment — split into those over a year overdue and those under. Restated every week for as long as the backlog stands; the daily expiry digest only ever reports documents that have just lapsed.',
   'Deployment', 'medium', true, true,
   -- in_app only from day one: migration 20260818220000 took the email channel
   -- off every digest as a deliberate noise decision, so seeding this one with
   -- email would immediately contradict that policy. The owner can turn email
   -- on per-kind in Notification Settings.
   array['in_app']::text[], false,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   -- route_via_registry TRUE: legacy resolution runs as `authenticated`, and a
   -- headless cron has no session, so it would resolve to zero supervisors.
   true, '2026-08-19')
on conflict (source, key) do update set
  label = excluded.label,
  description = excluded.description,
  topic = excluded.topic,
  severity = excluded.severity,
  action_required = excluded.action_required,
  channels = excluded.channels,
  mandatory = excluded.mandatory,
  audience = excluded.audience,
  route_via_registry = excluded.route_via_registry,
  added_on = excluded.added_on;
  -- `enabled` deliberately NOT refreshed — a manual kill in Settings must
  -- survive a re-apply of this migration.
