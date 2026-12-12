-- supabase/migrations/20270113100600_uir_required_switch.sql
-- PR C (plan: ~/claude-notes/plans/2026-11-29-ew-pr-c-uir-required-calendars-plan.md, Tasks 1-3).
-- A short UIR day counts only at clients whose "UIRs required" switch is ON, and only from the day it was switched on.
--
-- 1. SWITCH. clients.uirs_required (boolean not null default false) and clients.uirs_required_since (date, null). McDonald's is switched ON
--    with a NULL since (= counts from the beginning) ONLY on the run that adds the column (re-run safe: an admin who later switched it OFF
--    is never flipped back). A BEFORE INSERT OR UPDATE trigger owns `since` (the latest switch-on day, Manila): OFF->ON = today, ON->OFF =
--    NULL, flag unchanged = the old value kept (a direct write of the date is ignored), insert = today when ON else NULL. For session roles
--    (current_user authenticated / anon) the same trigger refuses a flag transition, or an insert with the flag ON, unless
--    master_sheet_can_edit() (the Clients edit permission; the clients UPDATE policy alone admits every admin-tier user); postgres and
--    service_role (this backfill, seeds, owner repairs) pass.
--    public.uir_day_required_since(store, detachment) is the ONE decision: NULL = not required or unresolved, '-infinity' = required with a
--    NULL since, else the since date. SECURITY INVOKER (reads stores / detachments / clients under the caller's RLS; an inactive session gets
--    NULL). Client resolution = coalesce(store.client_id, the store's detachment.client_id, the row detachment's client_id), the view's own rule.
-- 2. READERS. v_uir_shortfall_daily (-> v_uir_deviations, the compliance boards) keeps a day only when the client requires UIRs from that day
--    (body restated from 20261122110200, same 11 columns, security_invoker). uir_shortfall_by_guard is restated in full (the 12-19 body of
--    20261219100600 plus the switch and the client filter of part 4): the same rule inside `starts`. Both read uir_required_since_map(), the
--    set-returning form of the helper, resolved once per statement and hash-joined: the per-row scalar call failed the plan's 1.5x performance gate
--    (measured 28-35x slower as an SA), the map passes (about 1.2-1.4x on 31 days, about 1.1x on 366). v_uir_guard_attendance and v_uir_duty_day are
--    NOT changed (the night-shift attribution and the stats keep every client's attendance).
-- 3. uir_shortfall_by_day: per-day distinct guard counts over the same CTEs as the by-guard body, for the missed-days calendars.
-- 4. CLIENT OF A ROW (issue 2797). Two INDEPENDENT things, never mixed:
--    (a) VIEWER SCOPE, unchanged from 20261219100600 (lib/uir/row-scope.ts): a row is admitted when its detachment is in p_detachment_ids, or it has no
--        detachment and its store is in p_store_ids. A row WITH a detachment is never admitted through the store list (a sound-off's store_id is the
--        guard's HOME store, detachment_id the HOST it worked at), which keeps the own read apart from the covered read. The arrays are the VIEWER's
--        full scope as the caller holds it; nothing in SQL widens them.
--    (b) CLIENT of the row = its RESOLVED client, the board's rule (v_uir_shortfall_daily.client_id):
--        coalesce(store.client_id, the store's detachment's client_id, the row detachment's client_id), plain primary-key joins. Both readers take
--        two new parameters (NULL = not used), the same semantics as applyUirClientFilter in lib/uir/scope.ts:
--          p_client_id uuid           a single-client section: the resolved client must equal it (a row with no resolved client is out);
--          p_exclude_client_ids uuid[] the catch-all section: the resolved client is NULL or not in the list (an empty list = no filter).
--        Both NULL = no client filter (the 12-19 behaviour). The two may be combined (both must hold); callers pass one.
--    The signatures change, so the old ones (by_guard 5 args, by_day 7 args) are dropped and the new ones created: no overload is left behind.
--    Both functions stay SECURITY INVOKER (RLS of guard_soundoffs / dtr_entries / stores / detachments applies to the caller).
--
-- ROLLBACK (ordered; never CASCADE, it would drop v_uir_shortfall_daily and v_uir_deviations). The columns stay.
--   a. Restore v_uir_shortfall_daily: run the `create or replace view public.v_uir_shortfall_daily ... ` statement of
--      20261122110200_uir_night_shift_attribution.sql verbatim, plus its revoke / grant lines.
--   b. Restore uir_shortfall_by_guard: drop function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid, uuid, uuid[]); then run the
--      `create or replace function public.uir_shortfall_by_guard(...)` of 20261125130100_uir_shortfall_by_guard_bounded.sql verbatim (5 args) and the
--      anchored row-scope edit of the same function in 20261219100600_uir_queue_shortfall_row_scope.sql (its second do block), then
--      revoke execute ... from public, anon; grant execute ... to authenticated, service_role (5-arg signature).
--   c. drop function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[], uuid, uuid[]);
--   d. drop function public.uir_required_since_map();
--   e. drop trigger clients_uirs_required_since_guard on public.clients;  drop function public.clients_uirs_required_since_guard();
--   f. drop function public.uir_day_required_since(uuid, uuid);
--   App first (revert the PR), then this. The switch dates are kept (the columns stay) until the recovery is verified.
--   RESTORE of a wrongly cleared since (the trigger never lets an ordinary write put a date back; this is the owner-run repair):
--        alter table public.clients disable trigger clients_uirs_required_since_guard;
--        update public.clients set uirs_required = true, uirs_required_since = <the date to restore> where id = <client id>;
--        alter table public.clients enable trigger clients_uirs_required_since_guard;

set local lock_timeout = '5s';

-- ---- 1. columns, McDonald's backfill (only when the column was just added), trigger, helper -----------------------------------------------
do $cols$
declare
  v_added boolean := not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'clients' and column_name = 'uirs_required');
  v_n integer;
  v_row record;
begin
  alter table public.clients add column if not exists uirs_required boolean not null default false;
  alter table public.clients add column if not exists uirs_required_since date;

  -- The trigger (re)created below must not rewrite the backfill's NULL since; it is dropped here and rebuilt after.
  drop trigger if exists clients_uirs_required_since_guard on public.clients;

  if v_added then
    select count(*) into v_n from public.clients c where c.name = 'McDonalds';
    if v_n = 0 then
      raise notice 'uirs_required: no McDonalds client here (clean replay), backfill skipped';
    elsif v_n > 1 then
      raise exception 'uirs_required: % clients are named McDonalds, refusing to guess which one to switch ON', v_n;
    else
      update public.clients set uirs_required = true, uirs_required_since = null where name = 'McDonalds';
      select c.uirs_required, c.uirs_required_since into v_row from public.clients c where c.name = 'McDonalds';
      if not v_row.uirs_required or v_row.uirs_required_since is not null then
        raise exception 'uirs_required: the McDonalds backfill did not land (required=%, since=%)', v_row.uirs_required, v_row.uirs_required_since;
      end if;
    end if;
  end if;
end
$cols$;

create or replace function public.clients_uirs_required_since_guard()
returns trigger
language plpgsql
security invoker
set search_path = public
as $fn$
begin
  -- Who may flip the switch. The clients UPDATE policy admits every active admin-tier user, but the app gates this write on the Clients edit
  -- permission (requireSectionEdit('clients')), and an ON -> OFF clears the since date for good. So for the session roles (INVOKER guard:
  -- current_user, invariant 17) a flag transition, or an insert with the flag ON, needs master_sheet_can_edit(), the database form of that
  -- gate. postgres / service_role (the migration backfill, seeds, owner repairs) are not session roles and pass.
  if current_user in ('authenticated', 'anon')
     and ((tg_op = 'INSERT' and new.uirs_required) or (tg_op = 'UPDATE' and new.uirs_required is distinct from old.uirs_required))
     and not coalesce(public.master_sheet_can_edit(), false) then
    raise exception 'changing the UIRs-required switch needs edit access to Clients' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    new.uirs_required_since := case when new.uirs_required then (now() at time zone 'Asia/Manila')::date end;
  elsif new.uirs_required is distinct from old.uirs_required then
    new.uirs_required_since := case when new.uirs_required then (now() at time zone 'Asia/Manila')::date end;
  else
    -- Flag unchanged: a direct write of the date (backdating, clearing) is ignored.
    new.uirs_required_since := old.uirs_required_since;
  end if;
  return new;
end;
$fn$;
revoke all on function public.clients_uirs_required_since_guard() from public, anon, authenticated;

create trigger clients_uirs_required_since_guard
  before insert or update on public.clients
  for each row execute function public.clients_uirs_required_since_guard();

create or replace function public.uir_day_required_since(p_store_id uuid, p_detachment_id uuid)
returns date
language sql
stable
security invoker
set search_path = public
as $fn$
  select case when c.uirs_required then coalesce(c.uirs_required_since, '-infinity'::date) end
  from (select 1) x
  left join public.stores st on st.id = p_store_id
  left join public.detachments sd on sd.id = st.detachment_id
  left join public.detachments d on d.id = p_detachment_id
  left join public.clients c on c.id = coalesce(st.client_id, sd.client_id, d.client_id)
$fn$;
revoke all on function public.uir_day_required_since(uuid, uuid) from public, anon;
grant execute on function public.uir_day_required_since(uuid, uuid) to authenticated, service_role;
comment on function public.uir_day_required_since(uuid, uuid) is
  'The one decision of the UIRs-required switch for a duty row: NULL = not required (or the client cannot be resolved), -infinity = required with no since date, else the day it started counting. A short day counts when this is <= its report_date. SECURITY INVOKER: reads under the caller''s RLS.';


-- ---- postconditions, part 1 (every run) ----------------------------------------------------------------------------------------------------
do $post1$
declare
  v_fn pg_proc%rowtype;
  v_oid oid;
  v_name text;
begin
  -- columns
  if not exists (select 1 from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
                  where a.attrelid = 'public.clients'::regclass and a.attname = 'uirs_required' and a.attnotnull and not a.attisdropped
                    and a.atttypid = 'boolean'::regtype and pg_get_expr(d.adbin, d.adrelid) = 'false')
     or not exists (select 1 from pg_attribute a where a.attrelid = 'public.clients'::regclass and a.attname = 'uirs_required_since'
                    and not a.attnotnull and not a.attisdropped and a.atttypid = 'date'::regtype) then
    raise exception 'clients.uirs_required / uirs_required_since are not as designed';
  end if;

  -- trigger: BEFORE INSERT OR UPDATE (not OF a column), row-level, enabled, invoker function with a pinned search_path, no session grants
  if not exists (select 1 from pg_trigger t
                  where t.tgrelid = 'public.clients'::regclass and t.tgname = 'clients_uirs_required_since_guard' and not t.tgisinternal
                    and t.tgenabled = 'O' and t.tgtype & 1 = 1 and t.tgtype & 2 = 2 and t.tgtype & 4 = 4 and t.tgtype & 16 = 16
                    and t.tgattr::text = '') then
    raise exception 'clients_uirs_required_since_guard is not an enabled BEFORE INSERT OR UPDATE row trigger';
  end if;
  select * into v_fn from pg_proc where oid = 'public.clients_uirs_required_since_guard()'::regprocedure;
  if v_fn.prosecdef or v_fn.proconfig is distinct from array['search_path=public'] then
    raise exception 'clients_uirs_required_since_guard is not SECURITY INVOKER with search_path=public (proconfig=%)', v_fn.proconfig;
  end if;
  if has_function_privilege('anon', v_fn.oid, 'execute') or has_function_privilege('authenticated', v_fn.oid, 'execute')
     or exists (select 1 from aclexplode(v_fn.proacl) a where a.grantee = 0) then
    raise exception 'clients_uirs_required_since_guard must not be executable by public, anon or authenticated';
  end if;
  if position('master_sheet_can_edit' in v_fn.prosrc) = 0 then
    raise exception 'clients_uirs_required_since_guard does not carry the Clients edit gate';
  end if;

  foreach v_name in array array[
    'public.uir_day_required_since(uuid,uuid)'] loop
    v_oid := v_name::regprocedure;
    select * into v_fn from pg_proc where oid = v_oid;
    if v_fn.prosecdef or v_fn.provolatile <> 's' or v_fn.proconfig is distinct from array['search_path=public']
       or v_fn.prolang <> (select oid from pg_language where lanname = 'sql') then
      raise exception '% is not language sql stable security invoker with search_path=public as its only SET (proconfig=%)', v_name, v_fn.proconfig;
    end if;
    if has_function_privilege('anon', v_oid, 'execute')
       or not has_function_privilege('authenticated', v_oid, 'execute')
       or not has_function_privilege('service_role', v_oid, 'execute')
       or exists (select 1 from aclexplode(v_fn.proacl) a where a.grantee = 0) then
      raise exception '% grants are not authenticated + service_role only', v_name;
    end if;
  end loop;
end;
$post1$;

-- ---- 2. the readers: v_uir_shortfall_daily (body of 20261122110200 + the switch) and the in-place by-guard edit -----------------------------------
-- PERFORMANCE (plan Task 2b, measured on a private stack as an SA: 95 guards, 31 days 9.9 ms -> 282 ms, 366 days 29 ms -> 1000 ms): a per-row call of
-- uir_day_required_since (its search_path pin stops SQL inlining, so 4 joins under RLS per duty row) failed the 1.5x gate. The readers therefore read ONE
-- invoker set-returning function, uir_required_since_map(), resolved once per statement and hash-joined, with the helper's exact rule:
--   a store whose own client (or its detachment's client) is known decides, even when that client is OFF (NULL since); otherwise the row's detachment decides;
--   no client anywhere = no row = NULL = not required. uir_day_required_since stays for single-row callers and as the reference the tests compare the map to.
create or replace function public.uir_required_since_map()
returns table (store_id uuid, detachment_id uuid, since date)
language sql
stable
security invoker
set search_path = public
as $fn$
  select st.id, null::uuid,
         case when c.uirs_required then coalesce(c.uirs_required_since, '-infinity'::date) end
  from public.stores st
  left join public.detachments sd on sd.id = st.detachment_id
  join public.clients c on c.id = coalesce(st.client_id, sd.client_id)
  union all
  select null::uuid, d.id,
         case when c.uirs_required then coalesce(c.uirs_required_since, '-infinity'::date) end
  from public.detachments d
  join public.clients c on c.id = d.client_id
$fn$;
revoke all on function public.uir_required_since_map() from public, anon;
grant execute on function public.uir_required_since_map() to authenticated, service_role;
comment on function public.uir_required_since_map() is
  'uir_day_required_since for every store (rows with store_id) and detachment (rows with detachment_id) at once, resolved once per statement so a reader can hash-join it. A duty row is decided by its store''s row when there is one (even with a NULL since = OFF), else by its detachment''s row; no row = not required.';

create or replace view public.v_uir_shortfall_daily
with (security_invoker = true) as
WITH starts AS (
  select guard_id, store_id, detachment_id, shift, report_date
  from public.v_uir_guard_attendance
), uir_counts AS (
         SELECT dd.guard_id,
            dd.duty_date AS report_date,
            count(*)::integer AS uir_count
           FROM public.v_uir_duty_day dd
          WHERE dd.deleted_at IS NULL
          GROUP BY dd.guard_id, dd.duty_date
        ), req AS (
         -- UIRs-required switch, resolved once (see uir_required_since_map)
         SELECT r.store_id, r.detachment_id, r.since FROM public.uir_required_since_map() r
        )
 SELECT DISTINCT s.guard_id,
    e.full_name,
    e.guard_code,
    s.detachment_id,
    d.name AS detachment_name,
    s.store_id,
    st.name AS store_name,
    s.report_date,
    COALESCE(uc.uir_count, 0) AS uir_count,
    s.shift,
    COALESCE(st.client_id, sd.client_id, d.client_id) AS client_id
   FROM starts s
     LEFT JOIN uir_counts uc ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
     LEFT JOIN employees e ON e.id = s.guard_id
     LEFT JOIN detachments d ON d.id = s.detachment_id
     LEFT JOIN stores st ON st.id = s.store_id
     LEFT JOIN detachments sd ON sd.id = st.detachment_id
     LEFT JOIN (SELECT r.store_id, r.since FROM req r WHERE r.store_id IS NOT NULL) rs ON rs.store_id = s.store_id
     LEFT JOIN (SELECT r.detachment_id, r.since FROM req r WHERE r.detachment_id IS NOT NULL) rd ON rd.detachment_id = s.detachment_id
  -- A day counts only at a client that requires UIRs, from its since date (NULL = not required / unresolved).
  WHERE (CASE WHEN rs.store_id IS NOT NULL THEN rs.since ELSE rd.since END) <= s.report_date;
revoke all on public.v_uir_shortfall_daily from public, anon;
grant select on public.v_uir_shortfall_daily to authenticated, service_role;

-- uir_shortfall_by_guard, restated in full (a signature change needs a new function; the 12-19 body of 20261219100600 is carried line for line, the
-- night-shift attribution lives in v_uir_guard_attendance / v_uir_duty_day, untouched). Added: the switch (req map + rs/rd hash joins) and the client
-- filter of header part 4(b), joined by plain primary keys (rst = the row's store, rsd = that store's detachment, rdet = the row's detachment).
-- The old 5-arg function is dropped (DO-wrapped, re-run safe); the new one is create-or-replace, so a re-run on either earlier version converges.
do $drop_by_guard$
begin
  if to_regprocedure('public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid)') is not null then
    drop function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid);
  end if;
end
$drop_by_guard$;

create or replace function public.uir_shortfall_by_guard(
  p_store_ids          uuid[],
  p_detachment_ids     uuid[],
  p_from               date,
  p_to                 date,
  p_store_id           uuid   default null,
  p_client_id          uuid   default null,
  p_exclude_client_ids uuid[] default null
)
returns table (
  guard_id           uuid,
  zero_days          integer,
  one_days           integer,
  last_missed_date   date,
  last_store_id      uuid,
  last_detachment_id uuid,
  home_detachment_id uuid
)
language sql
stable
security invoker
set search_path = public
as $fn$
  with req as materialized (
    -- UIRs-required switch, resolved once per statement (see uir_required_since_map)
    select r.store_id, r.detachment_id, r.since from public.uir_required_since_map() r
  ), starts as (
    -- The guard-days in the window and scope. The evidence_at range is redundant with the report_date line (see
    -- v_uir_guard_attendance) and lets the sound-off arm use its submitted_at indexes under RLS.
    select a.guard_id, a.store_id, a.detachment_id, a.report_date
    from public.v_uir_guard_attendance a
    left join (select q.store_id, q.since from req q where q.store_id is not null) rs on rs.store_id = a.store_id
    left join (select q.detachment_id, q.since from req q where q.detachment_id is not null) rd on rd.detachment_id = a.detachment_id
    left join public.stores rst on rst.id = a.store_id
    left join public.detachments rsd on rsd.id = rst.detachment_id
    left join public.detachments rdet on rdet.id = a.detachment_id
    where a.report_date between p_from and p_to
      and a.evidence_at >= (p_from::timestamp at time zone 'Asia/Manila')
      and a.evidence_at <  ((p_to + 1)::timestamp at time zone 'Asia/Manila')
      -- VIEWER SCOPE (12-19 row-scope rule, lib/uir/row-scope.ts): the row's HOST detachment, or, for a row without one, its store.
      and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))
      and (case when rs.store_id is not null then rs.since else rd.since end) <= a.report_date
      -- CLIENT OF THE ROW, a filter apart from the scope above: the compliance board's client_id rule (applyUirClientFilter semantics).
      and (p_client_id is null or coalesce(rst.client_id, rsd.client_id, rdet.client_id) = p_client_id)
      and (p_exclude_client_ids is null
           or coalesce(rst.client_id, rsd.client_id, rdet.client_id) is null
           or not (coalesce(rst.client_id, rsd.client_id, rdet.client_id) = any(p_exclude_client_ids)))
      and (p_store_id is null or a.store_id = p_store_id)
  ), dd as materialized (
    -- Evaluate the duty-day CASE (and its NS EXISTS) ONCE per UIR, not once per predicate and group key.
    select v.guard_id, v.duty_date
    from public.v_uir_duty_day v
    where v.deleted_at is null
      and v.incident_date >= (p_from::timestamp at time zone 'Asia/Manila')
      and v.incident_date <  ((p_to + 1)::timestamp at time zone 'Asia/Manila') + interval '8 hours'
  ), counts as (
    -- A UIR counts for its duty day (v_uir_duty_day). A duty day inside [p_from, p_to] can only come from an incident between
    -- p_from 00:00 and p_to + 1 08:00 Manila (the night-shift rule moves a UIR back by at most one day, and only when it is
    -- before 08:00), so `dd` is bounded by that window and then cut to the duty days themselves.
    select dd.guard_id, dd.duty_date, count(*)::integer as uir_count
    from dd
    where dd.duty_date between p_from and p_to
    group by 1, 2
  ), days as (
    select s.guard_id, s.store_id, s.detachment_id, s.report_date, coalesce(c.uir_count, 0) as uir_count
    from starts s
    left join counts c on c.guard_id = s.guard_id and c.duty_date = s.report_date
  ), agg as (
    select v.guard_id,
           (count(distinct v.report_date) filter (where v.uir_count = 0))::integer as zero_days,
           (count(distinct v.report_date) filter (where v.uir_count = 1))::integer as one_days,
           max(v.report_date) as last_missed_date,
           -- Both picks use the SAME order, so they come from the same (latest, then lowest store/detachment id) row.
           (array_agg(v.store_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_store_id,
           (array_agg(v.detachment_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_detachment_id
    from days v
    where v.uir_count < 2
    group by v.guard_id
  )
  select a.guard_id, a.zero_days, a.one_days, a.last_missed_date, a.last_store_id, a.last_detachment_id,
         e.detachment_id as home_detachment_id
  from agg a
  left join public.employees e on e.id = a.guard_id
  order by a.guard_id;
$fn$;
revoke all on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid, uuid, uuid[]) from public, anon;
grant execute on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid, uuid, uuid[]) to authenticated, service_role;
comment on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid, uuid, uuid[]) is
  'Guards with a short UIR day (0 or 1 UIR) in the window, per guard. Scope = the 12-19 row-scope rule over the viewer''s own arrays; the section''s client is a separate filter on the row''s resolved client (p_client_id, or p_exclude_client_ids for the catch-all; both NULL = none). SECURITY INVOKER.';

-- ---- postconditions, part 2 (every run) ----------------------------------------------------------------------------------------------------
do $post2$
declare
  v_fn pg_proc%rowtype;
  v_cols text;
  v_name text;
  v_oid oid;
begin
  -- the view: 11 columns in order, invoker, SELECT-only grants, reads the map
  select string_agg(a.attname, ',' order by a.attnum) into v_cols from pg_attribute a
   where a.attrelid = 'public.v_uir_shortfall_daily'::regclass and a.attnum > 0 and not a.attisdropped;
  if v_cols <> 'guard_id,full_name,guard_code,detachment_id,detachment_name,store_id,store_name,report_date,uir_count,shift,client_id' then
    raise exception 'v_uir_shortfall_daily columns are %', v_cols;
  end if;
  if not coalesce((select c.reloptions @> array['security_invoker=true'] from pg_class c where c.oid = 'public.v_uir_shortfall_daily'::regclass), false) then
    raise exception 'v_uir_shortfall_daily lost security_invoker';
  end if;
  if has_table_privilege('anon', 'public.v_uir_shortfall_daily', 'select')
     or not has_table_privilege('authenticated', 'public.v_uir_shortfall_daily', 'select')
     or not has_table_privilege('service_role', 'public.v_uir_shortfall_daily', 'select')
     or has_table_privilege('authenticated', 'public.v_uir_shortfall_daily', 'insert, update, delete, truncate') then
    raise exception 'v_uir_shortfall_daily grants are not SELECT-only for authenticated + service_role';
  end if;
  if position('uir_required_since_map' in pg_get_viewdef('public.v_uir_shortfall_daily'::regclass)) = 0 then
    raise exception 'v_uir_shortfall_daily does not apply the UIRs-required switch';
  end if;

  -- the by-guard body: the switch is in, the 12-19 row-scope text stayed, and it still does not read the view
  select * into v_fn from pg_proc where oid = 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])'::regprocedure;
  if to_regprocedure('public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid)') is not null then
    raise exception 'the old 5-arg uir_shortfall_by_guard is still there (an ambiguous overload)';
  end if;
  if position('uir_required_since_map' in v_fn.prosrc) = 0 then
    raise exception 'uir_shortfall_by_guard does not apply the UIRs-required switch';
  end if;
  -- the 12-19 viewer-scope predicate, EXACTLY (no client arm inside it), and the separate resolved-client filter
  if position('and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))' in v_fn.prosrc) = 0 then
    raise exception 'uir_shortfall_by_guard lost the 12-19 row-scope predicate';
  end if;
  if position('coalesce(rst.client_id, rsd.client_id, rdet.client_id) = p_client_id' in v_fn.prosrc) = 0
     or position('= any(p_exclude_client_ids)' in v_fn.prosrc) = 0 then
    raise exception 'uir_shortfall_by_guard lost the resolved-client filter';
  end if;
  if position('rst.client_id <> rdet.client_id' in v_fn.prosrc) > 0 then
    raise exception 'uir_shortfall_by_guard still admits rows by a cross-client arm';
  end if;
  if position('v_uir_shortfall_daily' in v_fn.prosrc) > 0 then
    raise exception 'uir_shortfall_by_guard must not read v_uir_shortfall_daily';
  end if;

  -- the map and the by-guard function: invoker, stable, pinned search_path as the only SET; anon false, authenticated + service_role true, no PUBLIC
  foreach v_name in array array[
    'public.uir_required_since_map()',
    'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])'] loop
    v_oid := v_name::regprocedure;
    select * into v_fn from pg_proc where oid = v_oid;
    if v_fn.prosecdef or v_fn.provolatile <> 's' or v_fn.proconfig is distinct from array['search_path=public']
       or v_fn.prolang <> (select oid from pg_language where lanname = 'sql') then
      raise exception '% is not language sql stable security invoker with search_path=public as its only SET (proconfig=%)', v_name, v_fn.proconfig;
    end if;
    if has_function_privilege('anon', v_oid, 'execute')
       or not has_function_privilege('authenticated', v_oid, 'execute')
       or not has_function_privilege('service_role', v_oid, 'execute')
       or exists (select 1 from aclexplode(v_fn.proacl) a where a.grantee = 0) then
      raise exception '% grants are not authenticated + service_role only', v_name;
    end if;
  end loop;
end;
$post2$;

-- ---- 3. uir_shortfall_by_day -----------------------------------------------------------------------------------------------------------
-- The CTEs of uir_shortfall_by_guard (as edited above), plus a guard filter and an exclude list in `starts`; one row per day with a duty guard,
-- counting DISTINCT guards (a guard with two posts the same day is one guard-day).
do $drop_by_day$
begin
  if to_regprocedure('public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[])') is not null then
    drop function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[]);
  end if;
end
$drop_by_day$;

create or replace function public.uir_shortfall_by_day(
  p_store_ids          uuid[],
  p_detachment_ids     uuid[],
  p_from               date,
  p_to                 date,
  p_store_id           uuid   default null,
  p_guard_id           uuid   default null,
  p_exclude_guard_ids  uuid[] default '{}',
  p_client_id          uuid   default null,
  p_exclude_client_ids uuid[] default null
)
returns table (
  report_date  date,
  duty_guards  integer,
  zero_guards  integer,
  one_guards   integer
)
language sql
stable
security invoker
set search_path = public
as $fn$
  with req as materialized (
    -- UIRs-required switch, resolved once per statement (see uir_required_since_map)
    select r.store_id, r.detachment_id, r.since from public.uir_required_since_map() r
  ), starts as (
    select a.guard_id, a.store_id, a.detachment_id, a.report_date
    from public.v_uir_guard_attendance a
    left join (select q.store_id, q.since from req q where q.store_id is not null) rs on rs.store_id = a.store_id
    left join (select q.detachment_id, q.since from req q where q.detachment_id is not null) rd on rd.detachment_id = a.detachment_id
    left join public.stores rst on rst.id = a.store_id
    left join public.detachments rsd on rsd.id = rst.detachment_id
    left join public.detachments rdet on rdet.id = a.detachment_id
    where a.report_date between p_from and p_to
      and a.evidence_at >= (p_from::timestamp at time zone 'Asia/Manila')
      and a.evidence_at <  ((p_to + 1)::timestamp at time zone 'Asia/Manila')
      -- VIEWER SCOPE (12-19 row-scope rule): the row's HOST detachment, or, for a row without one, its store.
      and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))
      and (case when rs.store_id is not null then rs.since else rd.since end) <= a.report_date
      -- CLIENT OF THE ROW, a filter apart from the scope above: the compliance board's client_id rule (applyUirClientFilter semantics).
      and (p_client_id is null or coalesce(rst.client_id, rsd.client_id, rdet.client_id) = p_client_id)
      and (p_exclude_client_ids is null
           or coalesce(rst.client_id, rsd.client_id, rdet.client_id) is null
           or not (coalesce(rst.client_id, rsd.client_id, rdet.client_id) = any(p_exclude_client_ids)))
      and (p_store_id is null or a.store_id = p_store_id)
      and (p_guard_id is null or a.guard_id = p_guard_id)
      -- coalesce: an explicit NULL list must behave like '{}', not blank every row.
      and not (a.guard_id = any(coalesce(p_exclude_guard_ids, '{}')))
  ), dd as materialized (
    select v.guard_id, v.duty_date
    from public.v_uir_duty_day v
    where v.deleted_at is null
      and v.incident_date >= (p_from::timestamp at time zone 'Asia/Manila')
      and v.incident_date <  ((p_to + 1)::timestamp at time zone 'Asia/Manila') + interval '8 hours'
      and (p_guard_id is null or v.guard_id = p_guard_id)
  ), counts as (
    select dd.guard_id, dd.duty_date, count(*)::integer as uir_count
    from dd
    where dd.duty_date between p_from and p_to
    group by 1, 2
  ), days as (
    -- one row per guard-day on duty, with that day's UIR count (0 when none): the starts and the counts are stacked and
    -- folded by key, so no join estimate can turn this into a per-row re-scan of the counts
    select u.guard_id, u.d as report_date, max(u.n) as uir_count
    from (
      select s.guard_id, s.report_date as d, 1 as is_start, 0 as n from starts s
      union all
      select c.guard_id, c.duty_date, 0, c.uir_count from counts c
    ) u
    group by u.guard_id, u.d
    having max(u.is_start) = 1
  )
  select d.report_date,
         count(distinct d.guard_id)::integer,
         (count(distinct d.guard_id) filter (where d.uir_count = 0))::integer,
         (count(distinct d.guard_id) filter (where d.uir_count = 1))::integer
  from days d
  group by d.report_date
  order by d.report_date;
$fn$;
revoke all on function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[], uuid, uuid[]) from public, anon;
grant execute on function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[], uuid, uuid[]) to authenticated, service_role;
comment on function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[], uuid, uuid[]) is
  'Per duty day: distinct guards on duty, with no UIR, with one UIR (the missed-days calendars). Same scope (12-19 row-scope rule), client filter (p_client_id / p_exclude_client_ids on the row''s resolved client), window and UIRs-required rule as uir_shortfall_by_guard; duty_guards only tells that the day had duty.';

-- ---- postconditions, part 3 (every run) ----------------------------------------------------------------------------------------------------
do $post3$
declare
  v_fn pg_proc%rowtype;
  v_oid oid := 'public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[],uuid,uuid[])'::regprocedure;
begin
  select * into v_fn from pg_proc where oid = v_oid;
  if v_fn.prosecdef or v_fn.provolatile <> 's' or v_fn.proconfig is distinct from array['search_path=public']
     or v_fn.prolang <> (select oid from pg_language where lanname = 'sql') then
    raise exception 'uir_shortfall_by_day is not language sql stable security invoker with search_path=public as its only SET (proconfig=%)', v_fn.proconfig;
  end if;
  if has_function_privilege('anon', v_oid, 'execute')
     or not has_function_privilege('authenticated', v_oid, 'execute')
     or not has_function_privilege('service_role', v_oid, 'execute')
     or exists (select 1 from aclexplode(v_fn.proacl) a where a.grantee = 0) then
    raise exception 'uir_shortfall_by_day grants are not authenticated + service_role only';
  end if;
  if to_regprocedure('public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[])') is not null then
    raise exception 'the old 7-arg uir_shortfall_by_day is still there (an ambiguous overload)';
  end if;
  if position('uir_required_since_map' in v_fn.prosrc) = 0 or position('coalesce(p_exclude_guard_ids' in v_fn.prosrc) = 0
     or position('coalesce(rst.client_id, rsd.client_id, rdet.client_id) = p_client_id' in v_fn.prosrc) = 0
     or position('= any(p_exclude_client_ids)' in v_fn.prosrc) = 0
     or position('and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))' in v_fn.prosrc) = 0
     or position('rst.client_id <> rdet.client_id' in v_fn.prosrc) > 0 then
    raise exception 'uir_shortfall_by_day is not the switch-aware, client-filtered body';
  end if;
end;
$post3$;
