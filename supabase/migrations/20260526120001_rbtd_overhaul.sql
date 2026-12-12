-- RBTD Overhaul: digital IAS + boolean compliance criteria + late-3rd-day flag
-- + movement-scoped notifications + withdraw workflow.
--
-- Single consolidated migration so Phase 0 ships all schema dependencies at once.

begin;

-- ============================================================================
-- 1. New ias_records table (Investigation Action Slip — digital version).
-- ============================================================================
create table public.ias_records (
  id uuid primary key default gen_random_uuid(),
  parent_movement_id uuid references public.guard_movement_reports(id) on delete cascade,
  guard_id           uuid not null references public.employees(id),
  detachment_id      uuid references public.detachments(id),
  filed_by           uuid not null references auth.users(id),
  filed_at           timestamptz not null default now(),

  blotter_case_no       text unique,
  deviation             text,
  understanding_acceptance text,
  length_of_stay_months int,
  time_observed         timestamptz,

  -- A. Incident Report
  incident_who   text,
  incident_what  text,
  incident_where text,
  incident_when  timestamptz,
  incident_why   text,

  -- B. Supervisor's Recommendation
  offense                  text,
  demerits_offense         int,
  demerits_total_6mo       int,
  penalty_days             int,
  deferred_punishment_days int,
  ask_to_resign            boolean default false,
  post_suspension_action   text check (post_suspension_action in ('return','do_not_return')),
  commander_printed_name   text,
  commander_signed_at      timestamptz,

  -- C. Action Taken (Phase 2 — nullable, locked in UI until Discipline Officer role exists)
  action_taken                  text check (action_taken in (
                                  'warning','suspension','defer_suspension',
                                  'stagger_suspension','dismissal')),
  suspension_no_days            int,
  suspension_duration           text,
  rtb_date                      date,
  guard_signed_at               timestamptz,
  discipline_officer_id         uuid references auth.users(id),
  discipline_officer_signed_at  timestamptz,

  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create index ias_records_guard_id_idx on public.ias_records (guard_id);
create index ias_records_parent_idx   on public.ias_records (parent_movement_id);
create index ias_records_blotter_idx  on public.ias_records (blotter_case_no);

-- Sequence backing blotter_case_no generation (race-safe vs row-count approach)
create sequence public.ias_blotter_seq;

-- updated_at trigger (reuse existing helper if present; create if not)
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'set_updated_at') then
    create function public.set_updated_at() returns trigger language plpgsql as $fn$
    begin
      new.updated_at := now();
      return new;
    end;
    $fn$;
  end if;
end$$;

create trigger ias_records_set_updated_at
  before update on public.ias_records
  for each row execute function public.set_updated_at();

-- ============================================================================
-- 2. New RBTD columns on guard_movement_reports.
-- ============================================================================
alter table public.guard_movement_reports
  add column rbtd_uniform_ppe_ok          boolean,
  add column rbtd_grooming_ok             boolean,
  add column rbtd_same_type_count_30d     int,
  add column rbtd_texted_supv             boolean,
  add column rbtd_texted_person_id        uuid references public.employees(id),
  add column rbtd_texted_attachment_url   text,
  add column rbtd_called_supv             boolean,
  add column rbtd_called_person_id        uuid references public.employees(id),
  add column rbtd_called_attachment_url   text,
  add column rbtd_proof_presented_bool    boolean,
  add column rbtd_proof_attachment_url    text,
  add column rbtd_violation_count         int,
  add column rbtd_is_discipline_case      boolean,
  add column rbtd_ias_record_id           uuid references public.ias_records(id),
  add column rbtd_guard_explanation_url   text,
  add column rbtd_eligible_hazard_pay     boolean,
  add column rbtd_atd_attachment_url      text,
  add column rbtd_return_to_office_at     timestamptz;

-- ============================================================================
-- 3. Migrate legacy rbtd_attachment_url → rbtd_proof_attachment_url.
--    NOTE: do NOT drop the legacy column here. The current form still reads
--    it; drop happens in a follow-up migration after Phase 3 swaps the UI.
-- ============================================================================
update public.guard_movement_reports
   set rbtd_proof_attachment_url = rbtd_attachment_url
 where rbtd_attachment_url is not null;

-- ============================================================================
-- 4. Late-filed flag on 3rd-day updates (for filed-during-RBTD-review badge).
-- ============================================================================
alter table public.leave_3rd_day_status
  add column filed_during_rbtd_review boolean default false;

-- ============================================================================
-- 5. Backfill rbtd_violation_count + rbtd_is_discipline_case for existing rows.
--    Coarse: presence of legacy violation text → count = 1. Historical RBTDs
--    against prior-AWOL guards won't get the pill from this backfill —
--    intentional (form-open prior-AWOL check covers go-forward).
-- ============================================================================
update public.guard_movement_reports
   set rbtd_violation_count = case
     when rbtd_violation is null or rbtd_violation = '' then 0
     else 1
   end
 where movement_type = 'request_back_to_duty';

update public.guard_movement_reports
   set rbtd_is_discipline_case = (coalesce(rbtd_violation_count, 0) > 0)
 where movement_type = 'request_back_to_duty';

-- ============================================================================
-- 6. RLS on ias_records.
-- ============================================================================
alter table public.ias_records enable row level security;

create policy ias_records_select on public.ias_records
  for select using (
    exists (
      select 1 from public.guard_movement_reports gmr
       where gmr.id = ias_records.parent_movement_id
    )
  );

create policy ias_records_insert on public.ias_records
  for insert with check (filed_by = auth.uid());

create policy ias_records_update on public.ias_records
  for update using (filed_by = auth.uid())
  with check (filed_by = auth.uid());

-- ============================================================================
-- 7. Withdrawal columns + CHECK constraint update (Task 9.3).
--    Current constraint: review_status in ('pending','acknowledged','flagged','cancelled').
--    Adding 'withdrawn' for the new supervisor-initiated withdraw flow.
-- ============================================================================
alter table public.guard_movement_reports
  add column if not exists withdrawn_at      timestamptz,
  add column if not exists withdrawn_by      uuid references auth.users(id),
  add column if not exists withdrawn_reason  text;

alter table public.guard_movement_reports
  drop constraint if exists guard_movement_reports_review_status_check;

alter table public.guard_movement_reports
  add constraint guard_movement_reports_review_status_check
  check (review_status in ('pending','acknowledged','flagged','cancelled','withdrawn'));

-- ============================================================================
-- 8. Notification table extensions for movement-scoped notifications (Task 7.2).
--    Adds new FK columns alongside the existing related_request_id.
-- ============================================================================
alter table public.notifications
  add column if not exists related_movement_id uuid references public.guard_movement_reports(id) on delete cascade,
  add column if not exists related_guard_id    uuid references public.employees(id),
  add column if not exists related_detachment_id uuid references public.detachments(id);

commit;
