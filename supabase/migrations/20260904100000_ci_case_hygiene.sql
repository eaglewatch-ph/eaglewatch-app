-- 20260904100000_ci_case_hygiene.sql
-- Critical Incident case hygiene (spec: docs/superpowers/specs/2026-09-04-ci-stats-design.md §6, §8).
-- Ownership (assigned_to), police-CCTV step dates stamped by trigger, wider row
-- policy so an assignee can read and update a case they did not file, an
-- assignable-users RPC, and the `critical_incident.assigned` registry row.
--
-- Replays from zero: every data statement below touches 0 rows off-prod and
-- nothing asserts a count. No DO block, so lint:replay has nothing to scan.

-- 1. Columns ------------------------------------------------------------
alter table public.sa_critical_incidents
  add column if not exists assigned_to            uuid references public.profiles(id),
  add column if not exists assigned_at            timestamptz,
  add column if not exists assigned_by            uuid references public.profiles(id),
  add column if not exists cctv_requested_at      timestamptz,
  add column if not exists cctv_form_uploaded_at  timestamptz,
  add column if not exists cctv_given_at          timestamptz;

comment on column public.sa_critical_incidents.assigned_to is
  'Case owner. Defaults to the filing SA at insert; an officer may take it over. Null only when an admin clears it.';
comment on column public.sa_critical_incidents.assigned_by is
  'Who set assigned_to. Null = system default at filing / backfill.';
comment on column public.sa_critical_incidents.cctv_requested_at is
  'Stamped by ci_stamp_cctv_steps when cctv_requested flips true (kept if the user typed a date in the same save). Null = date unknown.';

-- 2. Index for the open-case board and the owner digest ------------------
create index if not exists sa_critical_incidents_assigned_open_idx
  on public.sa_critical_incidents (assigned_to)
  where is_resolved = false and deleted_at is null;

-- 3. CCTV step-date trigger ---------------------------------------------
-- On a false→true flip the stamp is filled only when null, so a date typed in
-- the same save wins and a later edit of the date is never overwritten. On a
-- true→false flip the stamp is cleared. The form stamp follows cctv_form_url:
-- set when the url appears or changes (unless the user typed a date in that
-- same save), cleared when the url is removed.
create or replace function public.ci_stamp_cctv_steps()
returns trigger
language plpgsql
set search_path = public
as $fn$
begin
  if tg_op = 'INSERT' then
    if new.cctv_requested is true then
      new.cctv_requested_at := coalesce(new.cctv_requested_at, now());
    else
      new.cctv_requested_at := null;
    end if;
    if new.cctv_form_url is not null then
      new.cctv_form_uploaded_at := coalesce(new.cctv_form_uploaded_at, now());
    else
      new.cctv_form_uploaded_at := null;
    end if;
    if new.cctv_given_to_police is true then
      new.cctv_given_at := coalesce(new.cctv_given_at, now());
    else
      new.cctv_given_at := null;
    end if;
    return new;
  end if;

  -- UPDATE
  if new.cctv_requested is true and old.cctv_requested is not true then
    new.cctv_requested_at := coalesce(new.cctv_requested_at, now());
  elsif new.cctv_requested is not true then
    new.cctv_requested_at := null;
  end if;

  if new.cctv_form_url is null then
    new.cctv_form_uploaded_at := null;
  elsif new.cctv_form_url is distinct from old.cctv_form_url then
    -- url appeared or changed: restamp unless the user typed a date in this save
    if new.cctv_form_uploaded_at is not distinct from old.cctv_form_uploaded_at then
      new.cctv_form_uploaded_at := now();
    end if;
  end if;

  if new.cctv_given_to_police is true and old.cctv_given_to_police is not true then
    new.cctv_given_at := coalesce(new.cctv_given_at, now());
  elsif new.cctv_given_to_police is not true then
    new.cctv_given_at := null;
  end if;

  return new;
end;
$fn$;

drop trigger if exists trg_ci_stamp_cctv_steps on public.sa_critical_incidents;
create trigger trg_ci_stamp_cctv_steps
  before insert or update of cctv_requested, cctv_form_url, cctv_given_to_police,
                             cctv_requested_at, cctv_form_uploaded_at, cctv_given_at
  on public.sa_critical_incidents
  for each row execute function public.ci_stamp_cctv_steps();

-- 3b. Ownership guard ---------------------------------------------------
-- Added after a security review of the widened policies below. The new
-- `assigned_to = auth.uid()` arm in the UPDATE policy's WITH CHECK makes
-- submitted_by mutable by a non-admin for the first time: an assignee could
-- (1) set submitted_by := self  -- passes: OLD matches on assigned_to, NEW on submitted_by
-- (2) set assigned_to  := anyone -- passes: OLD and NEW both match on submitted_by
-- which forges authorship, reassigns a case an SA may not reassign, and locks
-- the real filer out of their own report. Policies cannot see OLD, so this is
-- a trigger. Verified safe: the ONLY write of submitted_by in the codebase is
-- the INSERT payload in submitSACriticalIncident (actions.ts:982); the admin
-- reassign path writes detachment_id/sa_id only (lib/reports/reassign.ts).
create or replace function public.ci_guard_ownership()
returns trigger
language plpgsql
set search_path = public
as $fn$
declare
  v_uid      uuid := auth.uid();
  v_is_admin boolean;
begin
  -- No JWT = the service role, a migration or a cron. Those are trusted and
  -- must stay able to run the backfill and the e2e seeds.
  if v_uid is null then
    return new;
  end if;

  select coalesce(p.roles @> array['admin'::text], false)
    into v_is_admin
  from public.profiles p
  where p.id = v_uid;
  v_is_admin := coalesce(v_is_admin, false);

  if tg_op = 'INSERT' then
    -- The INSERT policy already pins submitted_by = auth.uid(). A non-admin
    -- may not hand a fresh case to somebody else: the filer owns what they file.
    if not v_is_admin then
      new.assigned_to := new.submitted_by;
      new.assigned_by := null;
      new.assigned_at := coalesce(new.assigned_at, now());
    end if;
    return new;
  end if;

  -- UPDATE. Authorship is immutable for every session that carries a JWT.
  if new.submitted_by is distinct from old.submitted_by then
    raise exception 'submitted_by is immutable on sa_critical_incidents (incident %)', old.id
      using errcode = 'check_violation';
  end if;

  -- A non-admin may only TAKE a case for themselves - never hand it on, never
  -- clear it. Mirrors assignMode()/applyAssignment(); this is the floor under them.
  if not v_is_admin
     and new.assigned_to is distinct from old.assigned_to
     and new.assigned_to is distinct from v_uid then
    raise exception 'Only an admin can assign a case to someone else'
      using errcode = 'insufficient_privilege';
  end if;

  -- assigned_by / assigned_at are the ownership audit trail. A non-admin must
  -- not be able to forge "assigned by <an officer>" or backdate the stamp over
  -- raw PostgREST, so derive both rather than trusting the payload. The app
  -- sends exactly these values already, so nothing legitimate changes.
  if not v_is_admin then
    if new.assigned_to is distinct from old.assigned_to then
      new.assigned_by := v_uid;
      new.assigned_at := now();
    else
      new.assigned_by := old.assigned_by;
      new.assigned_at := old.assigned_at;
    end if;
  end if;

  return new;
end;
$fn$;

drop trigger if exists trg_ci_guard_ownership on public.sa_critical_incidents;
create trigger trg_ci_guard_ownership
  before insert or update of submitted_by, assigned_to, assigned_by, assigned_at
  on public.sa_critical_incidents
  for each row execute function public.ci_guard_ownership();

-- 4. Row policies --------------------------------------------------------
-- Read live from pg_policies on 2026-09-04: three policies (sa insert / read
-- own or higher / own or admin update). INSERT is unchanged. SELECT and UPDATE
-- gain `assigned_to = auth.uid()`. is_active_user() and the (select auth.uid())
-- initplan form are kept exactly as the perf sweep left them.
drop policy if exists "sa_critical_incidents: read own or higher" on public.sa_critical_incidents;
create policy "sa_critical_incidents: read own or higher" on public.sa_critical_incidents
  as permissive for select to authenticated
  using (
    (select public.is_active_user())
    and (
      submitted_by = (select auth.uid())
      or assigned_to = (select auth.uid())
      or (select p.roles from public.profiles p where p.id = (select auth.uid())) && array['admin'::text, 'supervisor'::text]
    )
  );

drop policy if exists "sa_critical_incidents: own or admin update" on public.sa_critical_incidents;
create policy "sa_critical_incidents: own or admin update" on public.sa_critical_incidents
  as permissive for update to authenticated
  using (
    (select public.is_active_user())
    and (
      submitted_by = (select auth.uid())
      or assigned_to = (select auth.uid())
      or (select p.roles from public.profiles p where p.id = (select auth.uid())) @> array['admin'::text]
    )
  )
  with check (
    (select public.is_active_user())
    and (
      submitted_by = (select auth.uid())
      or assigned_to = (select auth.uid())
      or (select p.roles from public.profiles p where p.id = (select auth.uid())) @> array['admin'::text]
    )
  );
-- Consequence of WITH CHECK: a non-admin assignee who did not file the case
-- cannot hand it to someone else (the new row would satisfy neither predicate).
-- That matches §8: an SA may only "Take this case"; admins reassign.

-- 5. Assignable users ----------------------------------------------------
-- Active profiles that hold an admin tier or the sa role, with a role tag for
-- the picker. SECURITY INVOKER: profiles are readable by every active user
-- (policy authenticated_read_all), so nothing is widened here.
create or replace function public.ci_assignable_users()
returns table (id uuid, name text, role_tag text)
language sql stable security invoker set search_path = public
as $fn$
  select p.id,
         coalesce(nullif(p.full_name, ''), p.email) as name,
         case when p.roles @> array['admin'::text] then 'admin' else 'sa' end as role_tag
  from public.profiles p
  where p.status = 'active'
    and (p.roles @> array['admin'::text] or p.roles @> array['sa'::text])
  order by 3, 2;
$fn$;
grant execute on function public.ci_assignable_users() to authenticated;

-- 6. Backfill ------------------------------------------------------------
-- Every open, live incident is owned by its filer from its filing time.
-- Resolved incidents stay unassigned (their owner for statistics is resolved_by).
-- 0 rows off-prod; idempotent on prod (the where clause excludes already-owned rows).
update public.sa_critical_incidents
   set assigned_to = submitted_by,
       assigned_at = created_at,
       assigned_by = null
 where deleted_at is null
   and is_resolved = false
   and assigned_to is null;

-- 7. Notification registry row ------------------------------------------
insert into public.notification_registry (
  source, key, label, description, topic, severity, action_required,
  enabled, channels, mandatory, audience, route_via_registry, added_on
) values (
  'personal', 'critical_incident.assigned',
  'A critical incident was assigned to you',
  'You are now the owner of a critical incident case. Open it to review the report, chase the CCTV hand-over and resolve it.',
  'Reports & Incidents', 'medium', true,
  true, array['in_app', 'email']::text[], false,
  '[{"t":"assignee"}]'::jsonb,
  true, '2026-09-04'
)
on conflict (source, key) do nothing;
