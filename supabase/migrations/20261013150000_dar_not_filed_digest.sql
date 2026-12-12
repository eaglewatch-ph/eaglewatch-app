-- "DAR not filed" morning admin digest: the database half (follow-up 8 of #1392).
--
-- The supervisor alert (cron_dar_check_deadlines, every 15 min) tells a site's own supervisors, an hour after the
-- deadline, that a DAR is missing. Nobody at head-office level sees the pattern: which sites keep missing, for how long,
-- and which enrolled sites could not have filed at all. This adds the read side for a once-a-day (10:30 PHT) admin
-- summary that the app's cron route builds from it. The supervisor alert itself is NOT changed.
--
-- public.dar_not_filed_digest(p_work_date) returns one row per site the sweeper watches, using the sweeper's own filter
-- (20260918110000: is_dar_enabled, status operational / single_post, dar_submit_deadline_minutes > 0), with:
--   * deadline_at      the moment the supervisor alert fires for that date: dar_deadline_ts(site, date) + 60 minutes.
--                      Reuses dar_deadline_ts; its shift-end logic is not restated here.
--   * last_filed_date  newest work_date, on or before p_work_date, with a submitted / amended dar_entries row
--                      (NULL = never filed). A draft is not a filing, and neither is a filing dated after p_work_date.
--   * category, first match wins:
--       filed        a submitted / amended row exists for p_work_date
--       cannot_file  no active detachment_posts row created (PHT date) by p_work_date: the sweeper's "encodable" rule, so
--                    a site with nothing to encode is reported as such rather than as a miss
--       not_yet_due  deadline_at is unknown or still ahead of now()
--       missed       none of the above
-- Rows are ordered missed, cannot_file, not_yet_due, filed, then by site name.
--
-- SECURITY DEFINER because the only caller is the cron route's service-role client and the function reads tables a
-- session would be filtered on; service_role only, nothing else gets EXECUTE. Read-only (STABLE).
--
-- Registry: 'admin' / 'dar.not_filed_digest', in-app only, routed through the registry to the deployment and manhour
-- class admins and the deployment class managers. notification_registry_audience_valid accepts these targets (each
-- class_admin / class_manager target carries a string `c`). admin_notifications.type is unconstrained and its INSERT is
-- service-role only; the 20261012100100 hardening concerns the per-user `notifications` table, which this does not use.
-- The app_settings cursor holds the last work date a digest was sent for, so a retried cron run does not send twice.

create or replace function public.dar_not_filed_digest(p_work_date date)
returns table (
  detachment_id   uuid,
  detachment_name text,
  category        text,
  deadline_at     timestamptz,
  last_filed_date date
)
language sql
stable
security definer
set search_path = public
as $$
  select s.detachment_id, s.detachment_name, s.category, s.deadline_at, s.last_filed_date
    from (
      select d.id as detachment_id,
             d.name as detachment_name,
             x.deadline_at,
             (select max(e.work_date)
                from public.dar_entries e
               where e.detachment_id = d.id
                 and e.draft_or_submitted in ('submitted', 'amended')
                 and e.work_date <= p_work_date) as last_filed_date,
             case
               when exists (select 1 from public.dar_entries e
                             where e.detachment_id = d.id
                               and e.work_date = p_work_date
                               and e.draft_or_submitted in ('submitted', 'amended')) then 'filed'
               when not exists (select 1 from public.detachment_posts p
                                 where p.detachment_id = d.id
                                   and p.is_active
                                   and (p.created_at at time zone 'Asia/Manila')::date <= p_work_date) then 'cannot_file'
               when x.deadline_at is null or now() < x.deadline_at then 'not_yet_due'
               else 'missed'
             end as category
        from public.detachments d
        cross join lateral (
          select public.dar_deadline_ts(d.id, p_work_date) + interval '60 minutes' as deadline_at
        ) x
       where d.is_dar_enabled = true
         and d.status in ('operational', 'single_post')
         and d.dar_submit_deadline_minutes > 0
    ) s
   order by case s.category when 'missed' then 1 when 'cannot_file' then 2 when 'not_yet_due' then 3 else 4 end,
            s.detachment_name;
$$;

revoke all on function public.dar_not_filed_digest(date) from public, anon, authenticated;
grant execute on function public.dar_not_filed_digest(date) to service_role;

comment on function public.dar_not_filed_digest(date) is
  'Morning admin digest read side: every DAR-enrolled site the deadline sweeper watches, with its state for a work date '
  '(filed / cannot_file / not_yet_due / missed), the supervisor-alert instant (dar_deadline_ts + 60 min) and the last '
  'date a DAR was submitted or amended on or before it. service_role only.';

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'dar.not_filed_digest', 'DAR not filed (morning digest)',
   'Every morning at 10:30 PHT, a summary of DAR sites that did not file yesterday''s DAR, with how many days each has gone without one, plus enrolled sites that cannot file because they have no posts yet.',
   'DAR & Coverage', 'high', true, true, array['in_app'], false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true, '2026-10-13')
on conflict (source, key) do nothing;

insert into public.app_settings (key, value)
  values ('dar.not_filed_digest.last_work_date', '')
on conflict (key) do nothing;
