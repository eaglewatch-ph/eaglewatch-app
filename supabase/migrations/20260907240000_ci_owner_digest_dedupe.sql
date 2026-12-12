-- 20260907240000_ci_owner_digest_dedupe.sql
-- Coordinator quality review (ci-stats Task 17 followup): the owner-digest leg
-- of app/api/cron/ci-ops-digest/route.ts had no double-fire protection, unlike
-- the admin leg three lines above it (digestCadenceGate('admin', ADMIN_KIND)).
-- A manual re-trigger from the Cron Health page, or a platform double-invoke,
-- would send every case owner a duplicate email AND a duplicate in-app row.
--
-- Two independent guards, mirroring this repo's established patterns:
--
-- 1) Email: set email_throttle_seconds so sendEmail's `throttle` arg (added in
--    the same commit as this migration, app/api/cron/ci-ops-digest/route.ts)
--    is not inert — lib/notifications/email.ts:86-97 only enforces a throttle
--    when this column is non-null, and it was checked NULL for this kind on
--    production before writing this migration. 72000s = 20h: long enough
--    that a same-day re-run (minutes to a few hours later) is suppressed,
--    short enough that tomorrow's real ~24h-later 07:00 PHT run clears it
--    with a 4h margin against cron schedule jitter (Vercel cron delay, etc).
--
-- 2) In-app: a partial unique index on notifications, mirroring
--    20260520030700_notifications_dar_shortfall_unique.sql's dedupe-by-day
--    pattern exactly (same idea: one row per (recipient, day) for this kind).
--    The route now stamps a `digest_date` (todayPHT()) into the payload on
--    every owner-digest insert; a same-day re-run hits this unique violation,
--    which the route catches and skips cleanly (does not throw, does not
--    mark the cron run degraded — see the route's per-owner catch block).
--
-- Additive only. NOT applied by this commit — the owner reviews it before
-- prod like the two other migrations already waiting on this branch.

update public.notification_registry
   set email_throttle_seconds = 72000
 where source = 'personal'
   and key = 'critical_incident.owner_digest';

create unique index if not exists notifications_ci_owner_digest_dedupe_idx
  on public.notifications (recipient_id, (payload->>'digest_date'))
  where kind = 'critical_incident.owner_digest';
