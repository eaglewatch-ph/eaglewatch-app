-- 7th-Day Duty approval, PR A task 1: the tables, the control state, the grants and the read policies.
-- Nothing changes behaviour until `seven_day_control.activated_at` is set (a later PR activates it). No UI, cron or legacy RPC is touched here.
-- APPLY BEFORE THE MERGE (owner go): lib/dmc/placeholder-history-inventory.json names seven_day_duties.guard_id and
-- seven_day_advance_requests.guard_id, and dmc_claim_free_text_placeholder refuses a p_history pair with no FK into employees,
-- so every free-text DMC add would be refused between the deploy and this file going live.
--
-- Model (one row per guard and 7th-or-later duty date):
--   seven_day_duties          the day and its status (pending_sa, for_approval, returned, approved, rejected, void)
--   seven_day_submissions     one immutable justification per submit call (may cover many days); keeps the submitter's login AND every employee row that login belongs to
--   seven_day_decisions       one immutable decision per distinct submission per decide call (approved / returned / rejected / reopened)
--   seven_day_duty_links      which submission (and decision) covered which day, with a per-day evidence snapshot; superseded, never rewritten. The payroll and history source of truth
--   seven_day_advance_requests the SA's request for a guard's expected day 7 (filed on day 5 or 6)
--   seven_day_events          append-only event log. Delivery of in-app notices (a later PR) reads it after seven_day_control.delivered_through_event_id (no outbox table)
--   seven_day_control         one protected row: activation (durable, immutable), the floor, the reconcile pause, the job counters
--
-- Access (the authorization matrix, enforced here by RLS and by seven_day_caller_can in the next migration):
--   admin tier        judged ONLY by the admin row: needs the reports-sa VIEW right to read, plus the EDIT right to submit or decide. Their sa / supervisor
--                     roles and own-site scope never add access.
--   non-admin sa / supervisor  read the days whose CURRENT detachment is in viewer_scope_detachment_ids(), plus days covered by a dated coverage window.
--   Former-site access ends with the move: a superseded link whose snapshot site is outside the viewer's CURRENT scope is hidden from non-admins.
-- Policies are inline with initplan-wrapped helpers, like 20261207100001_own_site_write_scope.sql: no per-row DEFINER call.
--
-- Grants: session roles SELECT only on the six data tables; nothing on seven_day_control (read through seven_day_status()); nothing for anon; no sequence privilege
-- (identity columns). Writes happen only inside the DEFINER routines of the next migration (they run as the table owner).
--
-- ROLLBACK (nothing existed before; run in this order):
--   drop function if exists public.seven_day_status(); drop function if exists public.can_view_reports_sa_section();
--   drop table if exists public.seven_day_events, public.seven_day_duty_links, public.seven_day_advance_requests, public.seven_day_duties,
--     public.seven_day_decisions, public.seven_day_submissions, public.seven_day_control cascade;
--   drop function if exists public.seven_day_control_guard(); drop function if exists public.seven_day_links_guard(); drop function if exists public.seven_day_immutable_guard();

-- 1. the caller-bound reports-sa VIEW check (the database mirror of canViewSection(access, 'reports-sa'); can_edit_reports_sa_section() is the EDIT twin, 20270118140000).
create or replace function public.can_view_reports_sa_section()
returns boolean
language sql stable security definer set search_path = ''
as $fn$
  select coalesce(public.doc201_admin_can_view_section((select auth.uid()), 'reports-sa'), false)
$fn$;
comment on function public.can_view_reports_sa_section() is
  'Mirror of canViewSection(access, ''reports-sa'') for the caller (auth.uid()): an active super_admin / department_manager, else a classification with no all/read restriction on reports-sa. Used by the 7th-Day Duty policies and routines.';
revoke execute on function public.can_view_reports_sa_section() from public, anon;
grant execute on function public.can_view_reports_sa_section() to authenticated, service_role;

-- 2. trigger functions (plain INVOKER: they only compare OLD and NEW and raise)
create or replace function public.seven_day_immutable_guard()
returns trigger
language plpgsql set search_path = ''
as $fn$
begin
  raise exception '% rows are immutable', tg_table_name using errcode = '55000';
end;
$fn$;
revoke execute on function public.seven_day_immutable_guard() from public, anon, authenticated, service_role;

-- links: only decision_id (null -> value, once) and superseded_at / superseded_reason (null -> value, once) may change
create or replace function public.seven_day_links_guard()
returns trigger
language plpgsql set search_path = ''
as $fn$
begin
  if tg_op <> 'UPDATE' then
    raise exception 'seven_day_duty_links rows cannot be deleted' using errcode = '55000';
  end if;
  if (new.id, new.duty_id, new.submission_id, new.work_date, new.detachment_id_snapshot, new.detachment_name_snapshot, new.client_kind_snapshot,
      new.day_number_snapshot, new.streak_start_snapshot, new.shift_snapshot, new.linked_at)
     is distinct from
     (old.id, old.duty_id, old.submission_id, old.work_date, old.detachment_id_snapshot, old.detachment_name_snapshot, old.client_kind_snapshot,
      old.day_number_snapshot, old.streak_start_snapshot, old.shift_snapshot, old.linked_at) then
    raise exception 'seven_day_duty_links: the evidence columns are immutable' using errcode = '55000';
  end if;
  if old.decision_id is not null and new.decision_id is distinct from old.decision_id then
    raise exception 'seven_day_duty_links: the decision is set once' using errcode = '55000';
  end if;
  if old.superseded_at is not null
     and (new.superseded_at is distinct from old.superseded_at or new.superseded_reason is distinct from old.superseded_reason) then
    raise exception 'seven_day_duty_links: a superseded link is final' using errcode = '55000';
  end if;
  return new;
end;
$fn$;
revoke execute on function public.seven_day_links_guard() from public, anon, authenticated, service_role;

-- control: activation and the floor are durable; the row is never deleted
create or replace function public.seven_day_control_guard()
returns trigger
language plpgsql set search_path = ''
as $fn$
begin
  if tg_op <> 'UPDATE' then
    raise exception 'seven_day_control cannot be deleted or truncated' using errcode = '55000';
  end if;
  if old.activated_at is not null
     and (new.activated_at is distinct from old.activated_at or new.floor is distinct from old.floor) then
    raise exception 'seven_day_control: activation and the floor are immutable once set' using errcode = '55000';
  end if;
  new.updated_at := now();
  return new;
end;
$fn$;
revoke execute on function public.seven_day_control_guard() from public, anon, authenticated, service_role;

-- 3. seven_day_control (singleton)
create table public.seven_day_control (
  id                          boolean primary key default true check (id),
  activated_at                timestamptz,
  floor                       date,
  reconcile_paused            boolean not null default false,
  -- chained reconcile job (leg 2): the refresh bumps refresh_generation, the reconcile job records the generation it processed
  refresh_generation          bigint not null default 0,
  reconciled_generation       bigint not null default 0,
  -- delivery cursor (a later PR): the last seven_day_events.id whose notices were delivered; null until the first delivery run
  delivered_through_event_id  bigint,
  updated_at                  timestamptz not null default now(),
  updated_by                  uuid,
  constraint seven_day_control_activation_pair_chk check ((activated_at is null) = (floor is null))
);
-- table-grant-ok: seven_day_control — service-role only: it holds the activation switch, so no session role holds a privilege and there is no policy; the app reads it through seven_day_status() (DEFINER).
alter table public.seven_day_control enable row level security;
grant select, update on public.seven_day_control to service_role;
insert into public.seven_day_control (id) values (true);
create trigger seven_day_control_guard_upd before update on public.seven_day_control
  for each row execute function public.seven_day_control_guard();
create trigger seven_day_control_guard_del before delete on public.seven_day_control
  for each row execute function public.seven_day_control_guard();
create trigger seven_day_control_guard_trunc before truncate on public.seven_day_control
  for each statement execute function public.seven_day_control_guard();

create or replace function public.seven_day_status()
returns table (active boolean, floor date, paused boolean)
language sql stable security definer set search_path = ''
as $fn$
  select c.activated_at is not null, c.floor, c.reconcile_paused from public.seven_day_control c limit 1
$fn$;
comment on function public.seven_day_status() is
  'The 7th-Day Duty switch for the app: active = durably activated (never reopened by pausing), floor = first work date covered, paused = reconcile paused.';
revoke execute on function public.seven_day_status() from public, anon;
grant execute on function public.seven_day_status() to authenticated, service_role;

-- 4. submissions (before duties: a day points at its current submission). advance_request_id is wired below (the two tables point at each other).
create table public.seven_day_submissions (
  id                          uuid primary key default gen_random_uuid(),
  reason_preset               text not null check (reason_preset in ('no_reliever', 'reliever_awol', 'client_request', 'guard_request', 'emergency', 'other')),
  reason_text                 text not null check (char_length(btrim(reason_text)) between 10 and 1000),
  submitted_by_login          uuid not null,
  submitted_by_employee       uuid,
  -- every employee whose user_id or linked_user_ids held the login when it submitted (linked_user_ids is not unique across employees): the self-decision rule compares against the SET
  submitted_by_employee_set   uuid[] not null default '{}'::uuid[],
  on_behalf                   boolean not null default false,
  advance_request_id          uuid,
  created_at                  timestamptz not null default now()
);

create table public.seven_day_decisions (
  id                          uuid primary key default gen_random_uuid(),
  submission_id               uuid not null references public.seven_day_submissions (id),
  outcome                     text not null check (outcome in ('approved', 'returned', 'rejected', 'reopened')),
  note                        text,
  decided_by_login            uuid not null,
  decided_by_employee         uuid,
  decided_by_employee_set     uuid[] not null default '{}'::uuid[],
  created_at                  timestamptz not null default now(),
  constraint seven_day_decisions_note_chk check (
    case when outcome = 'approved' then note is null or char_length(btrim(note)) <= 1000
         else note is not null and char_length(btrim(note)) between 10 and 1000 end)
);
create index seven_day_decisions_submission_idx on public.seven_day_decisions (submission_id);

-- 5. duties (no FK on detachment_id: an admin merge deletes the source site; reconcile re-points the row through detachment_merges)
create table public.seven_day_duties (
  id                          uuid primary key default gen_random_uuid(),
  guard_id                    uuid not null references public.employees (id),
  work_date                   date not null,
  detachment_id               uuid not null,
  client_kind                 text not null check (client_kind in ('mcdonalds', 'planet-sports')),
  shift                       text,
  streak_start                date not null,
  streak_bounded              boolean not null,
  day_number                  int not null check (day_number >= 7),
  status                      text not null check (status in ('pending_sa', 'for_approval', 'returned', 'approved', 'rejected', 'void')),
  pending_since               timestamptz,
  current_submission_id       uuid references public.seven_day_submissions (id),
  current_decision_id         uuid references public.seven_day_decisions (id),
  version                     int not null default 1,
  -- set while the source day is missing from the streak data (a transient DTR blip); the day is voided only after it has been missing for 60 minutes
  missing_since               timestamptz,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  constraint seven_day_duties_guard_date_uq unique (guard_id, work_date),
  constraint seven_day_duties_pending_since_chk check ((status in ('pending_sa', 'returned')) = (pending_since is not null))
);
create index seven_day_duties_queue_idx on public.seven_day_duties (client_kind, status, work_date desc, id);
create index seven_day_duties_detachment_idx on public.seven_day_duties (detachment_id);
create index seven_day_duties_guard_streak_idx on public.seven_day_duties (guard_id, streak_start);

-- 6. advance requests (the expected day 7, filed on day 5 or 6)
create table public.seven_day_advance_requests (
  id                          uuid primary key default gen_random_uuid(),
  guard_id                    uuid not null references public.employees (id),
  expected_date               date not null,
  expected_streak_start       date not null,
  detachment_id               uuid not null,
  client_kind                 text not null check (client_kind in ('mcdonalds', 'planet-sports')),
  status                      text not null check (status in ('for_approval', 'returned', 'approved', 'rejected', 'expired', 'used')),
  current_submission_id       uuid not null references public.seven_day_submissions (id),
  current_decision_id         uuid references public.seven_day_decisions (id),
  applied_duty_id             uuid references public.seven_day_duties (id),
  version                     int not null default 1,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now()
);
create unique index seven_day_advance_open_uq on public.seven_day_advance_requests (guard_id, expected_date) where status not in ('expired', 'used');
create index seven_day_advance_detachment_idx on public.seven_day_advance_requests (detachment_id);

-- a submission and its request point at each other: the submission's side is deferred so the submission can be inserted first
alter table public.seven_day_submissions
  add constraint seven_day_submissions_advance_fk foreign key (advance_request_id) references public.seven_day_advance_requests (id) deferrable initially deferred;
create index seven_day_submissions_advance_idx on public.seven_day_submissions (advance_request_id) where advance_request_id is not null;

-- 7. links: the immutable history and the payroll source of truth (at most one LIVE link per day)
create table public.seven_day_duty_links (
  id                          bigint generated always as identity primary key,
  duty_id                     uuid not null references public.seven_day_duties (id),
  submission_id               uuid not null references public.seven_day_submissions (id),
  decision_id                 uuid references public.seven_day_decisions (id),
  work_date                   date not null,
  detachment_id_snapshot      uuid not null,
  detachment_name_snapshot    text not null,
  client_kind_snapshot        text not null,
  day_number_snapshot         int not null,
  streak_start_snapshot       date not null,
  shift_snapshot              text,
  linked_at                   timestamptz not null default now(),
  superseded_at               timestamptz,
  superseded_reason           text check (superseded_reason in ('voided', 'site_changed', 'resubmitted', 'restored', 'reopened')),
  constraint seven_day_duty_links_superseded_pair_chk check ((superseded_at is null) = (superseded_reason is null))
);
create unique index seven_day_duty_links_live_uq on public.seven_day_duty_links (duty_id) where superseded_at is null;
create index seven_day_duty_links_duty_idx on public.seven_day_duty_links (duty_id, id);
create index seven_day_duty_links_submission_idx on public.seven_day_duty_links (submission_id);
create index seven_day_duty_links_decision_idx on public.seven_day_duty_links (decision_id) where decision_id is not null;

-- 8. events (append-only). repeat events carry guard_id + event_month (one per guard and month); overdue events carry the pending_since episode they remind about.
create table public.seven_day_events (
  id                          bigint generated always as identity primary key,
  duty_id                     uuid references public.seven_day_duties (id),
  advance_request_id          uuid references public.seven_day_advance_requests (id),
  event                       text not null check (event in ('created', 'submitted', 'resubmitted', 'approved', 'returned', 'rejected', 'reopened', 'voided', 'restored',
                                'site_changed', 'site_merged', 'evidence_changed', 'advance_submitted', 'advance_resubmitted', 'advance_applied', 'expired', 'overdue', 'repeat')),
  from_status                 text,
  to_status                   text,
  submission_id               uuid references public.seven_day_submissions (id),
  decision_id                 uuid references public.seven_day_decisions (id),
  actor_login                 uuid,
  detachment_id               uuid,
  guard_id                    uuid,
  event_month                 date,
  pending_since               timestamptz,
  at                          timestamptz not null default now(),
  constraint seven_day_events_subject_chk check (
    case when event = 'repeat' then num_nonnulls(duty_id, advance_request_id) = 0 and guard_id is not null and event_month is not null
         else num_nonnulls(duty_id, advance_request_id) = 1 end),
  constraint seven_day_events_overdue_chk check (event <> 'overdue' or (duty_id is not null and pending_since is not null))
);
create unique index seven_day_events_repeat_uq on public.seven_day_events (guard_id, event_month) where event = 'repeat';
create unique index seven_day_events_overdue_uq on public.seven_day_events (duty_id, pending_since) where event = 'overdue';
create index seven_day_events_duty_idx on public.seven_day_events (duty_id, id) where duty_id is not null;
create index seven_day_events_advance_idx on public.seven_day_events (advance_request_id, id) where advance_request_id is not null;

-- 9. immutability triggers (links: partial; submissions, decisions, events: none)
create trigger seven_day_duty_links_guard_upd before update on public.seven_day_duty_links
  for each row execute function public.seven_day_links_guard();
create trigger seven_day_duty_links_guard_del before delete on public.seven_day_duty_links
  for each row execute function public.seven_day_links_guard();
create trigger seven_day_duty_links_guard_trunc before truncate on public.seven_day_duty_links
  for each statement execute function public.seven_day_immutable_guard();
create trigger seven_day_submissions_guard before update or delete on public.seven_day_submissions
  for each row execute function public.seven_day_immutable_guard();
create trigger seven_day_submissions_guard_trunc before truncate on public.seven_day_submissions
  for each statement execute function public.seven_day_immutable_guard();
create trigger seven_day_decisions_guard before update or delete on public.seven_day_decisions
  for each row execute function public.seven_day_immutable_guard();
create trigger seven_day_decisions_guard_trunc before truncate on public.seven_day_decisions
  for each statement execute function public.seven_day_immutable_guard();
create trigger seven_day_events_guard before update or delete on public.seven_day_events
  for each row execute function public.seven_day_immutable_guard();
create trigger seven_day_events_guard_trunc before truncate on public.seven_day_events
  for each statement execute function public.seven_day_immutable_guard();

-- 10. grants: session SELECT only; service_role reads (every write goes through the DEFINER routines, which run as the owner)
grant select on public.seven_day_duties, public.seven_day_submissions, public.seven_day_decisions, public.seven_day_duty_links,
  public.seven_day_advance_requests, public.seven_day_events to authenticated;
grant select on public.seven_day_duties, public.seven_day_submissions, public.seven_day_decisions, public.seven_day_duty_links,
  public.seven_day_advance_requests, public.seven_day_events to service_role;

-- 11. RLS: SELECT only. The admin arm and the non-admin arm are exclusive: an admin-tier caller is judged by the admin row alone.
alter table public.seven_day_duties enable row level security;
alter table public.seven_day_submissions enable row level security;
alter table public.seven_day_decisions enable row level security;
alter table public.seven_day_duty_links enable row level security;
alter table public.seven_day_advance_requests enable row level security;
alter table public.seven_day_events enable row level security;

create policy "seven_day_duties: read" on public.seven_day_duties
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      ((select public.is_admin_tier()) and (select public.can_view_reports_sa_section()))
      or (
        not (select public.is_admin_tier())
        and (
          detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
          or exists (select 1
                       from unnest((select public.viewer_coverage_window_detachments())::uuid[],
                                   (select public.viewer_coverage_window_froms())::date[],
                                   (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                      where w.d = detachment_id and work_date between w.f and w.u)
        )
      )
    )
  );

create policy "seven_day_advance_requests: read" on public.seven_day_advance_requests
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      ((select public.is_admin_tier()) and (select public.can_view_reports_sa_section()))
      or (
        not (select public.is_admin_tier())
        and (
          detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
          or exists (select 1
                       from unnest((select public.viewer_coverage_window_detachments())::uuid[],
                                   (select public.viewer_coverage_window_froms())::date[],
                                   (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                      where w.d = detachment_id and expected_date between w.f and w.u)
        )
      )
    )
  );

-- a link is readable with its day (the duty policy applies inside the EXISTS); a SUPERSEDED link also needs its snapshot site to be in the viewer's CURRENT scope
-- unless the viewer is an admin with the view right (the new site's SA must not read the old site's reasons)
create policy "seven_day_duty_links: read" on public.seven_day_duty_links
  as permissive for select to authenticated
  using (
    (select public.is_active_user())
    and exists (select 1 from public.seven_day_duties d where d.id = duty_id)
    and (
      superseded_at is null
      or ((select public.is_admin_tier()) and (select public.can_view_reports_sa_section()))
      or (not (select public.is_admin_tier()) and detachment_id_snapshot = any ((select public.viewer_scope_detachment_ids())::uuid[]))
    )
  );

create policy "seven_day_submissions: read" on public.seven_day_submissions
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      ((select public.is_admin_tier()) and (select public.can_view_reports_sa_section()))
      or exists (select 1 from public.seven_day_duty_links l where l.submission_id = seven_day_submissions.id)
      or exists (select 1 from public.seven_day_advance_requests a where a.id = seven_day_submissions.advance_request_id)
    )
  );

create policy "seven_day_decisions: read" on public.seven_day_decisions
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      ((select public.is_admin_tier()) and (select public.can_view_reports_sa_section()))
      or exists (select 1 from public.seven_day_submissions s where s.id = submission_id)
    )
  );

-- events: an event of a readable day or request; the guard-level `repeat` event names neither, so only an admin with the view right reads it
create policy "seven_day_events: read" on public.seven_day_events
  as permissive for select to authenticated
  using (
    (select public.is_active_user()) and (
      ((select public.is_admin_tier()) and (select public.can_view_reports_sa_section()))
      or (duty_id is not null and exists (select 1 from public.seven_day_duties d where d.id = duty_id))
      or (advance_request_id is not null and exists (select 1 from public.seven_day_advance_requests a where a.id = advance_request_id))
    )
  );
