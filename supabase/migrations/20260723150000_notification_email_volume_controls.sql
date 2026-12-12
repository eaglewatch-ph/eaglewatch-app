-- Notification Settings PR4 — email volume controls.
-- Spec: docs/superpowers/specs/2026-07-23-notification-settings-pr4-design.md
--
-- 1) Two per-kind dials on the registry (both nullable = no control, today's
--    behavior — this migration changes NO live behavior):
--      email_throttle_seconds — min interval between emails of this kind to the
--        SAME recipient address (email channel only; in-app never suppressed).
--      email_fanout_cap — max recipients emailed for one fire; over cap → the
--        whole email blast is suppressed (in-app untouched). All-or-nothing by
--        design: audience order carries no priority, "first N" would be arbitrary.
-- 2) A purpose-built atomic last-sent CAS (NOT consume_rate_limit: its weighted
--    sliding window degenerates to one-email-then-starvation at limit=1, and the
--    rate_limit_buckets cleanup deletes rows after 2h, corrupting windows > 2h).
-- 3) Staged (inert) 4h throttle on the 3 arrival kinds — their email channel is
--    OFF (20260723110000); re-enabling is a separate owner decision per rung.

alter table notification_registry
  add column if not exists email_throttle_seconds int
    constraint notification_registry_throttle_positive check (email_throttle_seconds > 0),
  add column if not exists email_fanout_cap int
    constraint notification_registry_fanout_cap_positive check (email_fanout_cap > 0);

comment on column notification_registry.email_throttle_seconds is
  'Min seconds between emails of this kind to the same recipient (null = no throttle). Email channel only.';
comment on column notification_registry.email_fanout_cap is
  'Max recipients emailed per fire; over cap suppresses the whole blast (null = no cap). Email channel only.';

create table public.email_throttle_claims (
  claim_key    text primary key,           -- 'throttle:{source}:{kind}:{to_email}'
  last_sent_at timestamptz not null
);

alter table public.email_throttle_claims enable row level security;
-- service_role only; no anon/authenticated access (matches rate_limit_buckets).
revoke all on public.email_throttle_claims from anon, authenticated;
grant all on public.email_throttle_claims to service_role;

comment on table public.email_throttle_claims is
  'Per-(kind,recipient) last-email stamps for the notification email throttle. Written exclusively via try_claim_email_throttle(). Cleanup: weekly pg_cron deletes rows older than 30 days (TTL must exceed the largest configurable throttle, 24h).';

-- Atomic claim: returns true (and stamps now()) when no claim exists or the
-- existing claim is older than the interval; false when inside the interval.
-- Exact min-interval semantics — no window math, no starvation, no TTL hazard.
create or replace function public.try_claim_email_throttle(
  p_key text,
  p_min_interval_seconds int
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claimed boolean;
begin
  insert into email_throttle_claims (claim_key, last_sent_at)
  values (p_key, now())
  on conflict (claim_key) do update
    set last_sent_at = now()
    where email_throttle_claims.last_sent_at
          < now() - make_interval(secs => p_min_interval_seconds)
  returning true into v_claimed;
  return coalesce(v_claimed, false);
end;
$$;

revoke all on function public.try_claim_email_throttle(text, int) from public, anon, authenticated;
grant execute on function public.try_claim_email_throttle(text, int) to service_role;

-- Weekly cleanup (Sun 03:30 UTC). 30-day retention >> 24h max throttle preset,
-- so cleanup can never delete a claim that still gates a send.
select cron.schedule(
  'email-throttle-claims-cleanup',
  '30 3 * * 0',
  $$delete from public.email_throttle_claims where last_sent_at < now() - interval '30 days'$$
);

-- Staged arrival throttle (inert: channels=['in_app'] since 20260723110000).
update notification_registry
   set email_throttle_seconds = 14400
 where source = 'personal'
   and key in ('arrival_soundoff_overdue',
               'arrival_soundoff_officer_escalation',
               'arrival_soundoff_manager_escalation');
