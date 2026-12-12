-- Notification Settings PR4 — per-kind digest cadence.
-- Owner-tunable override on top of a digest cron's native schedule: slow a
-- digest down (daily/weekly, at most one send per period) or turn its email
-- leg off entirely, without touching who receives it or disabling the
-- underlying data collection. Enforced by lib/notifications/digest-cadence.ts
-- via the same email_throttle_claims CAS table as the recipient throttle
-- (20260723150000) — a distinct 'cadence:' key prefix keyed per (source,kind)
-- rather than per-recipient, so it can never collide with a 'throttle:' row.
--
-- No seeds: null everywhere = today's behavior (the cron's own schedule),
-- this migration changes NO live behavior.

alter table notification_registry
  add column if not exists email_digest_cadence text
    constraint notification_registry_digest_cadence_valid
    check (email_digest_cadence in ('daily','weekly','off'));

comment on column notification_registry.email_digest_cadence is
  'Digest kinds only: cadence override checked by the digest cron. null = the cron''s native schedule; daily/weekly = at most one send per period (CAS-gated); off = skip the email leg entirely. Non-digest kinds ignore it.';
