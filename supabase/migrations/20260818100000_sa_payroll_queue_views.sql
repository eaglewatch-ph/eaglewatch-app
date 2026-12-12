-- SA Payroll Approval queue — flattened read model + filter-option lists.
--
-- WHY A VIEW: the admin queue at /dashboard/reports/admin/sa-payroll now sorts
-- and filters server-side (before .range()), including by the SA's name and the
-- payroll period. PostgREST cannot ORDER a parent by a to-one embedded column —
-- `order=employees.full_name` silently no-ops and the rows come back in the
-- default order — so the two joins are flattened here instead of embedded.
--
-- `queue_status` folds the two-column pending/draft distinction into ONE
-- filterable column. A DMC row is auto-created the moment an SA opens the
-- payroll page for a period (app/dashboard/reports/securityassistant/payroll/
-- page.tsx), so `review_status='pending' AND submitted_at IS NULL` means "opened
-- but never submitted" — a draft, not review work. Each queue section is then a
-- single equality predicate instead of a status + null-check pair that every
-- caller had to remember to write the same way.
--
-- `total_hours` is summed here so it is sortable server-side. The three bucket
-- columns are only written by submitPayrollForApproval, so drafts legitimately
-- read 0.00 — the UI renders those as "—", not as a zero total.

create or replace view public.v_sa_payroll_dmc_rows
with (security_invoker = true) as
select
  d.id,
  d.sa_id,
  d.payroll_period_id,
  d.review_status,
  case
    when d.review_status = 'pending' and d.submitted_at is null then 'draft'
    else d.review_status
  end                                             as queue_status,
  d.reviewer_id,
  d.reviewed_at,
  d.reviewer_notes,
  d.submitted_at,
  d.created_at,
  d.total_mcdo_hours,
  d.total_operation_hours,
  d.total_admin_hours,
  coalesce(d.total_mcdo_hours, 0)
    + coalesce(d.total_operation_hours, 0)
    + coalesce(d.total_admin_hours, 0)            as total_hours,
  e.full_name                                     as sa_name,
  e.guard_code                                    as sa_guard_code,
  p.period_code,
  p.start_date                                    as period_start,
  p.end_date                                      as period_end,
  p.dmc_submission_date                           as period_deadline
from public.sa_payroll_dmcs d
left join public.employees       e on e.id = d.sa_id
left join public.payroll_periods p on p.id = d.payroll_period_id;

-- Filter-option lists. Each is grouped over the DMC table itself, so the
-- dropdowns offer exactly the periods / SAs / reviewers that actually have a DMC
-- — not every payroll period ever seeded (300+) or every employee (~11k) — and
-- each option carries its own tally. Aggregating in SQL is what keeps the page
-- from paging the whole table client-side just to dedupe and count two columns,
-- which would grow with every payroll cycle.

create or replace view public.v_sa_payroll_dmc_periods
with (security_invoker = true) as
select
  p.id          as payroll_period_id,
  p.period_code,
  p.start_date  as period_start,
  p.end_date    as period_end,
  count(*)      as dmc_count
from public.sa_payroll_dmcs d
join public.payroll_periods p on p.id = d.payroll_period_id
group by p.id, p.period_code, p.start_date, p.end_date;

create or replace view public.v_sa_payroll_dmc_sas
with (security_invoker = true) as
select
  e.id         as sa_id,
  e.full_name  as sa_name,
  e.guard_code as sa_guard_code,
  count(*)     as dmc_count
from public.sa_payroll_dmcs d
join public.employees e on e.id = d.sa_id
group by e.id, e.full_name, e.guard_code;

-- Reviewers who have actually decided a DMC. Names are resolved separately from
-- `profiles` (its RLS is narrower than this view's, so joining it here would
-- drop whole rows for some readers instead of just the name).
create or replace view public.v_sa_payroll_dmc_reviewers
with (security_invoker = true) as
select
  d.reviewer_id,
  count(*) as dmc_count
from public.sa_payroll_dmcs d
where d.reviewer_id is not null
group by d.reviewer_id;

-- security_invoker=true above means every read still runs under the caller's
-- own RLS on sa_payroll_dmcs ("sa_dmc: read own or sa+"), so the views add no
-- privilege. anon is never granted — these are staff surfaces only, and an
-- explicit revoke keeps the Supabase "exposed view" advisor quiet if a future
-- blanket grant lands.
grant select on public.v_sa_payroll_dmc_rows      to authenticated;
grant select on public.v_sa_payroll_dmc_periods   to authenticated;
grant select on public.v_sa_payroll_dmc_sas       to authenticated;
grant select on public.v_sa_payroll_dmc_reviewers to authenticated;

revoke all on public.v_sa_payroll_dmc_rows      from anon;
revoke all on public.v_sa_payroll_dmc_periods   from anon;
revoke all on public.v_sa_payroll_dmc_sas       from anon;
revoke all on public.v_sa_payroll_dmc_reviewers from anon;

grant all on public.v_sa_payroll_dmc_rows       to service_role;
grant all on public.v_sa_payroll_dmc_periods    to service_role;
grant all on public.v_sa_payroll_dmc_sas        to service_role;
grant all on public.v_sa_payroll_dmc_reviewers  to service_role;
