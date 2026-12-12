-- supabase/migrations/20270124110000_dmc_signed_overdue_registry.sql
--
-- WHY (#3242): once a payroll period has closed, the store manager's signed DMC is due on payroll_periods.dmc_submission_date. Nobody was told
-- when it passed. The daily cron dmc-signed-overdue (lib/dmc/overdue-reminder.ts) now sends
--   dmc.signed_overdue_sa           one in-app reminder to each Security Assistant of the store, once per (login, store, period), and
--   dmc.signed_overdue_admin_count  one in-app count notice a day to the Manhour admins / managers while any store is overdue.
-- Both are PERSONAL notices (one notifications row per recipient, never the shared admin inbox: that row shows the store to every admin, outside
-- Manhour too), in-app only, mandatory = false like dmc.signed_scan_by_sa (neither kind is in optional_notification_kinds, so there is no per-user opt-out; the registry `enabled` switch in Settings
-- turns either off). The SA audience is the store's SA logins (subject_guard, passed by the cron); the admin audience is the Manhour admin /
-- manager classifications, narrowed again in code by recipientsWhoCanViewDmc.
--
-- ORDER: apply before or after the code; until the rows exist the cron's strict resolveDispatch finds no registry row (not routed) and
-- sends nothing.
-- ROLLBACK: roll the cron back (remove the vercel.json entry), then
--   delete from public.notification_registry where source = 'personal' and key in ('dmc.signed_overdue_sa', 'dmc.signed_overdue_admin_count');

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
values
  ('personal', 'dmc.signed_overdue_sa', 'Signed DMC overdue (Security Assistant)',
   'Reminds a Security Assistant that the store manager''s signed DMC for a closed payroll period is past its due date. One reminder per store and period; the signed copy is attached on the DMC page.',
   'Manpower & Manhour', 'medium', true, true, '{in_app}', false,
   '[{"t":"subject_guard"}]', '2026-12-08', true),
  ('personal', 'dmc.signed_overdue_admin_count', 'Signed DMC overdue (daily count for Manhour)',
   'Once a day, while any store is past the due date for its signed DMC, tells each Manhour admin and manager how many stores are overdue. Opens the Unsigned DMC tab.',
   'Manpower & Manhour', 'medium', false, true, '{in_app}', false,
   '[{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"manhour"}]', '2026-12-08', true)
on conflict (source, key) do nothing;

-- Double-fire guard (same pattern as 20260907240000_ci_owner_digest_dedupe.sql: a kind-scoped partial unique index on notifications). The cron's
-- "already sent" check is a read before the insert, so two overlapping runs (a manual re-trigger from Cron Health, a platform double-invoke) could both
-- send the same reminder or the same day's count. The second insert now hits 23505, which the cron tolerates per recipient. Both kinds are new, so no
-- existing row can violate the index; a plain (non-CONCURRENTLY) build is the repo's norm inside a migration transaction and the kind predicate keeps it tiny.
create unique index if not exists notifications_dmc_signed_overdue_sa_dedupe_idx
  on public.notifications (recipient_id, (payload->>'detachment_id'), (payload->>'period_code'), (payload->>'period_start'), (payload->>'period_end'))
  where kind = 'dmc.signed_overdue_sa';

create unique index if not exists notifications_dmc_signed_overdue_admin_count_dedupe_idx
  on public.notifications (recipient_id, (payload->>'as_of'))
  where kind = 'dmc.signed_overdue_admin_count';
-- ROLLBACK (added): drop index if exists public.notifications_dmc_signed_overdue_sa_dedupe_idx, public.notifications_dmc_signed_overdue_admin_count_dedupe_idx;

-- One statement for "is the login still allowed to attach a copy to this store" AND the insert, so a reassignment between a check and an insert cannot
-- send the store's name to its former SA. The kind is fixed here (never a parameter); the caller is the cron (service_role) only. SECURITY INVOKER: it
-- runs with service_role's own rights on notifications and calls the service_role-only ownership rule. Returns true when a row was inserted, false when
-- the store is not in the login's write scope; a unique violation (the dedupe index above) propagates as 23505.
create or replace function public.dmc_insert_signed_overdue_notice(p_recipient uuid, p_detachment uuid, p_payload jsonb)
returns boolean
language plpgsql volatile security invoker set search_path = ''
as $fn$
declare
  v_n int;
begin
  insert into public.notifications (recipient_id, kind, payload)
  select p_recipient, 'dmc.signed_overdue_sa', p_payload
   where p_detachment = any (public.dmc_owner_detachment_ids(p_recipient, true));
  get diagnostics v_n = row_count;
  return v_n > 0;
end
$fn$;
revoke all on function public.dmc_insert_signed_overdue_notice(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.dmc_insert_signed_overdue_notice(uuid, uuid, jsonb) to service_role;
-- ROLLBACK (added): drop function if exists public.dmc_insert_signed_overdue_notice(uuid, uuid, jsonb);
