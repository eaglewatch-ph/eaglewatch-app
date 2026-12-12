-- "Days without DAR": the SQL rule, in one place.
--
-- The admin DAR dashboard and the 10:30 PHT morning digest both want the same number per DAR-enrolled site: how many
-- consecutive work days, counted back from the newest one whose supervisor alert has already fired, the site has not
-- filed a DAR. Two readers must never disagree, so the rule lives here once:
--
--   public.dar_days_without_core(p_date, p_detachment_ids, p_now)   the rule. STABLE, SECURITY INVOKER; no session role
--                                                                    (anon, authenticated, service_role) can execute it:
--                                                                    only owner-run definer callers (the two below) reach it.
--   public.dar_days_without(p_date, p_detachment_ids)                admin-dashboard wrapper: SECURITY DEFINER, raises
--                                                                    42501 unless (SELECT is_admin_tier()), authenticated.
--   public.dar_not_filed_digest_v2(p_work_date)                      the digest's read side: core(p_work_date, NULL, now())
--                                                                    minus not_counted, service_role only.
--   public.dar_not_filed_digest(date)                                NOT modified. Rolling the app back to the previous
--                                                                    deploy must keep working, so the old RPC stays as-is.
--
-- ROWS FOR not_counted. deadline_at, last_filed_date and never_filed are populated for not_counted rows too (never_filed is
-- simply last_filed_date IS NULL); consumers must key off day_state, never off those columns, to decide whether a row counts.
--
-- INPUT. The wrapper and v2 raise 22023 for a NULL or non-finite p_date. A far-future p_date is harmless: the cutoff search
-- starts at least(p_date, today), so it never walks a long series.
--
-- ACCESS. The wrapper returns every requested site to any admin-tier role (admin, super_admin, department_manager), while the
-- underlying dar_entries RLS is narrower for roles without the literal 'admin': a deliberate widening, the gate below is the
-- access control. The core runs as the function owner when a definer wrapper calls it, so RLS applies on NEITHER path: the
-- admin-tier gate in the wrapper (and service_role-only EXECUTE on v2) is the access control. service_role is revoked from
-- the wrapper and the core on purpose: default privileges keep service_role=X on every new function (20260907130000) and
-- the born-closed trigger only removes PUBLIC (20260923140000).
--
-- THE RULE (per site, for a work date p_date, evaluated at p_now; PHT = Asia/Manila throughout)
--   scope        is_dar_enabled, status in (operational, single_post), dar_submit_deadline_minutes > 0: the sweeper's own
--                filter (20260918110000). p_detachment_ids NULL = every site in scope; non-NULL = exactly those ids, and
--                an out-of-scope id comes back as not_counted.
--   filing       a dar_entries row with draft_or_submitted in (submitted, amended). A draft is not a filing.
--   deadline_at  dar_deadline_ts(site, date) + 60 minutes: the instant the supervisor alert fires. Reuses dar_deadline_ts;
--                its shift-end logic is not restated here. "Passed" means deadline_at <= p_now.
--   anchor_date  PHT date of detachments.dar_enabled_at (NULL when never recorded). Filings before it are ignored (a
--                re-enabled site starts again), and a date before it is not_counted. A continuously enrolled site whose
--                posts were replaced keeps its history: posts never move the anchor.
--   day_state    for p_date itself, first match wins:
--                  not_counted  out of scope, p_date after today (PHT of p_now), or p_date before anchor_date
--                  filed        a filing exists for p_date
--                  cannot_file  no active detachment_posts row created (PHT date) on or before p_date
--                  not_yet_due  deadline_at unknown or still ahead of p_now
--                  missed       none of the above
--                Identical to dar_not_filed_digest for in-scope sites whose anchor_date is NULL or <= p_date.
--   cutoff_date  the newest work date <= p_date whose deadline_at has passed (NULL if none). Searched backwards from
--                min(p_date, today) down to lo = greatest(anchor, least(p_date, today - k - 2)) with
--                k = ceil((dar_submit_deadline_minutes + 60) / 1440). A duty window ends by the next morning, so every
--                date <= today - k - 2 has passed; the search therefore spans at most k + 3 days and needs no fixed cap
--                (a 4320-minute or even a 527040-minute offset still finds its day).
--   first_post   PHT date of the site's earliest detachment_posts.created_at, active AND inactive (so a replaced post keeps
--                the history). Internal; not returned.
--   days_without NULL for not_counted / cannot_file. 0 when no cutoff, or the newest filing is on/after the cutoff.
--                Otherwise cutoff - last_filed_date; with no filing at all, cutoff - start + 1 where
--                start = greatest(anchor_date, first_post): a site cannot file before it has a post, so enrolling a site
--                with no posts yet does not pre-load a streak of days it could not file (clamped at 0 when the cutoff
--                is earlier than start); and NULL when there is neither a filing nor an anchor (a legacy site: "never
--                filed", no number).
--   never_filed  last_filed_date IS NULL.
--
-- The core is LANGUAGE sql (no plpgsql OUT-column ambiguity with dar_entries.detachment_id); every column is qualified.

create or replace function public.dar_days_without_core(
  p_date           date,
  p_detachment_ids uuid[],
  p_now            timestamptz
)
returns table (
  detachment_id   uuid,
  detachment_name text,
  day_state       text,
  deadline_at     timestamptz,
  anchor_date     date,
  cutoff_date     date,
  last_filed_date date,
  days_without    int,
  never_filed     boolean
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with ctx as (
    select (p_now at time zone 'Asia/Manila')::date as today
  ),
  base as (
    select d.id,
           d.name,
           (d.dar_enabled_at at time zone 'Asia/Manila')::date as anchor,
           coalesce(d.dar_submit_deadline_minutes, 0) as mins,
           (d.is_dar_enabled = true
            and d.status in ('operational', 'single_post')
            and d.dar_submit_deadline_minutes > 0) as in_scope_raw
      from public.detachments d
     where case when p_detachment_ids is null
                then d.is_dar_enabled = true
                     and d.status in ('operational', 'single_post')
                     and d.dar_submit_deadline_minutes > 0
                else d.id = any (p_detachment_ids)
           end
  ),
  gate as (
    select b.id, b.name, b.anchor, b.mins, c.today,
           coalesce(b.in_scope_raw, false) as in_scope,
           coalesce(b.in_scope_raw
                    and p_date <= c.today
                    and (b.anchor is null or p_date >= b.anchor), false) as counted,
           -- lowest date the cutoff search needs to visit (see header); finite even with no anchor
           greatest(coalesce(b.anchor, '-infinity'::date),
                    least(p_date, c.today - ceil((b.mins + 60) / 1440.0)::int - 2)) as lo
      from base b
     cross join ctx c
  ),
  calc as (
    select g.id,
           g.name,
           g.anchor,
           g.counted,
           x.deadline_at,
           f.last_filed,
           f.filed_on_date,
           pst.has_post,
           pst.first_post,
           cut.cutoff
      from gate g
     cross join lateral (
       select public.dar_deadline_ts(g.id, p_date) + interval '60 minutes' as deadline_at
     ) x
     cross join lateral (
       -- scalar max() + exists(): each is one index probe on dar_entries(detachment_id, work_date), not a scan of the history
       select (select max(e.work_date)
                 from public.dar_entries e
                where e.detachment_id = g.id
                  and e.draft_or_submitted in ('submitted', 'amended')
                  and e.work_date >= coalesce(g.anchor, '-infinity'::date)
                  and e.work_date <= p_date) as last_filed,
              exists (select 1
                        from public.dar_entries e
                       where e.detachment_id = g.id
                         and e.draft_or_submitted in ('submitted', 'amended')
                         and e.work_date = p_date) as filed_on_date
     ) f
     cross join lateral (
       select exists (select 1
                        from public.detachment_posts p
                       where p.detachment_id = g.id
                         and p.is_active
                         and (p.created_at at time zone 'Asia/Manila')::date <= p_date) as has_post,
              -- earliest post ever, active or not: the first date the site could have filed (replacement keeps history)
              (select (min(p.created_at) at time zone 'Asia/Manila')::date
                 from public.detachment_posts p
                where p.detachment_id = g.id) as first_post
     ) pst
     left join lateral (
       -- generate_series with a negative step emits newest first, so LIMIT 1 stops at the first passed date; starting at
       -- least(p_date, today) keeps a far-future p_date from building a long series
       select s.c::date as cutoff
         from generate_series(least(p_date, g.today)::timestamp, g.lo::timestamp, interval '-1 day') as s(c)
        where g.counted
          and public.dar_deadline_ts(g.id, s.c::date) + interval '60 minutes' <= p_now
        limit 1
     ) cut on true
  ),
  st as (
    select k.*,
           case
             when not k.counted then 'not_counted'
             when k.filed_on_date then 'filed'
             when not k.has_post then 'cannot_file'
             when k.deadline_at is null or p_now < k.deadline_at then 'not_yet_due'
             else 'missed'
           end as day_state
      from calc k
  )
  select s.id as detachment_id,
         s.name as detachment_name,
         s.day_state,
         s.deadline_at,
         s.anchor as anchor_date,
         s.cutoff as cutoff_date,
         s.last_filed as last_filed_date,
         case
           when s.day_state in ('not_counted', 'cannot_file') then null
           when s.cutoff is null then 0
           when s.last_filed >= s.cutoff then 0
           when s.last_filed is not null then s.cutoff - s.last_filed
           when s.anchor is not null then greatest(0, s.cutoff - greatest(s.anchor, s.first_post) + 1)
           else null
         end::int as days_without,
         (s.last_filed is null) as never_filed
    from st s;
$$;

revoke execute on function public.dar_days_without_core(date, uuid[], timestamptz)
  from public, anon, authenticated, service_role;

comment on function public.dar_days_without_core(date, uuid[], timestamptz) is
  'Days-without-DAR rule (see migration 20261020100000 header). SECURITY INVOKER, no session role can execute it: only the '
  'owner-run definer wrappers dar_days_without and dar_not_filed_digest_v2 reach it. RLS does not apply on those paths. '
  'deadline_at, last_filed_date and never_filed are populated for not_counted rows too: key off day_state. The dashboard '
  'wrapper shows all sites to any admin-tier role while dar_entries RLS is narrower for roles without the literal admin.';

-- ---- admin dashboard wrapper -------------------------------------------------------------------------------------------
create or replace function public.dar_days_without(
  p_date           date,
  p_detachment_ids uuid[]
)
returns table (
  detachment_id   uuid,
  detachment_name text,
  day_state       text,
  deadline_at     timestamptz,
  anchor_date     date,
  cutoff_date     date,
  last_filed_date date,
  days_without    int,
  never_filed     boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not (select public.is_admin_tier()) then
    raise exception 'admin tier required' using errcode = '42501';
  end if;
  if p_date is null or not isfinite(p_date) then
    raise exception 'p_date must be a finite date' using errcode = '22023';
  end if;
  return query
    select c.detachment_id, c.detachment_name, c.day_state, c.deadline_at, c.anchor_date,
           c.cutoff_date, c.last_filed_date, c.days_without, c.never_filed
      from public.dar_days_without_core(p_date, p_detachment_ids, now()) c;
end;
$$;

revoke execute on function public.dar_days_without(date, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.dar_days_without(date, uuid[]) to authenticated;

comment on function public.dar_days_without(date, uuid[]) is
  'Admin DAR dashboard read side of the days-without-DAR rule: one row per requested site (NULL = every site the sweeper '
  'watches). Raises 42501 unless the caller is in the admin tier. SECURITY DEFINER: RLS does not apply, the gate is the access control.';

-- ---- digest v2 ---------------------------------------------------------------------------------------------------------
create or replace function public.dar_not_filed_digest_v2(p_work_date date)
returns table (
  detachment_id   uuid,
  detachment_name text,
  category        text,
  deadline_at     timestamptz,
  last_filed_date date,
  days_without    int,
  never_filed     boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if p_work_date is null or not isfinite(p_work_date) then
    raise exception 'p_work_date must be a finite date' using errcode = '22023';
  end if;
  return query
    select c.detachment_id, c.detachment_name, c.day_state as category, c.deadline_at,
           c.last_filed_date, c.days_without, c.never_filed
      from public.dar_days_without_core(p_work_date, null, now()) c
     where c.day_state <> 'not_counted'
     order by case c.day_state when 'missed' then 1 when 'cannot_file' then 2 when 'not_yet_due' then 3 else 4 end,
              c.detachment_name, c.detachment_id;
end;
$$;

revoke execute on function public.dar_not_filed_digest_v2(date) from public, anon, authenticated;
grant execute on function public.dar_not_filed_digest_v2(date) to service_role;

comment on function public.dar_not_filed_digest_v2(date) is
  'Morning admin digest read side, v2: dar_not_filed_digest plus the days-without count and never_filed, with filings before a '
  're-enabled site''s anchor ignored. Same ordering. Sites enabled after p_work_date are omitted. service_role only. The '
  'original dar_not_filed_digest stays for rollback.';

do $$ begin
  if has_function_privilege('anon', 'public.dar_days_without_core(date, uuid[], timestamptz)', 'execute')
     or has_function_privilege('authenticated', 'public.dar_days_without_core(date, uuid[], timestamptz)', 'execute')
     or has_function_privilege('service_role', 'public.dar_days_without_core(date, uuid[], timestamptz)', 'execute')
     or has_function_privilege('anon', 'public.dar_days_without(date, uuid[])', 'execute')
     or has_function_privilege('service_role', 'public.dar_days_without(date, uuid[])', 'execute')
     or not has_function_privilege('authenticated', 'public.dar_days_without(date, uuid[])', 'execute')
     or has_function_privilege('anon', 'public.dar_not_filed_digest_v2(date)', 'execute')
     or has_function_privilege('authenticated', 'public.dar_not_filed_digest_v2(date)', 'execute')
     or not has_function_privilege('service_role', 'public.dar_not_filed_digest_v2(date)', 'execute') then
    raise exception 'days-without function grants are wrong';
  end if;
end $$;  -- replay-ok: pure privilege assertion, no prod rows involved
