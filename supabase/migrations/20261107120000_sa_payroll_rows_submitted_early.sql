-- 20261107120000_sa_payroll_rows_submitted_early.sql
--
-- v_sa_payroll_dmc_rows gets ONE more column, appended LAST: submitted_early. It backs the admin queue's "Submitted early" lens.
--
-- WHY A VIEW COLUMN: the lens goes through applySaPayrollFilter (lib/sa-payroll/queue.ts), which also drives the queue page, its section
-- and pill counts, the CSV export and bulk Approve's "Select all matching" (resolvePendingIds in queue-actions.ts). PostgREST cannot compare
-- two columns (submitted_at against period_end), so the view carries the answer and the filter is a plain `submitted_early = true`.
--
-- DEFINITION: the PHT (Asia/Manila) calendar date of submitted_at is BEFORE the period's last day. A DMC with no submit stamp or no period
-- row reads false, never NULL (coalesce), so `eq('submitted_early', true)` and any `neq` agree. This is the SQL twin of isSubmittedEarly in
-- lib/sa-payroll/queue.ts (phtDateOf(submitted_at) < period_end): 15:59:59Z on the day before the end is 23:59:59 PHT of that day (early),
-- 16:00:00Z is already the last day (not early). A UTC ::date would be wrong by up to 8 hours of every day.
--
-- WHAT STAYS: the select list is the one in 20260818100000_sa_payroll_queue_views.sql, every column in the same order (CREATE OR REPLACE
-- VIEW may only append columns). WITH (security_invoker = true) is restated on purpose: a replace without the WITH clause RESETS the option,
-- and the view would then read sa_payroll_dmcs / employees / payroll_periods as its owner and bypass the caller's RLS. Grants and the
-- authenticated write revoke (20260922120000) survive a replace, so none are touched here: authenticated keeps SELECT only, anon nothing,
-- service_role all.
--
-- ORDER OF OPERATIONS: this must be applied to production BEFORE the code that filters on the column merges (a lens query against a view
-- without the column errors). Additive and safe to apply early: old code never names the column. Rollback: a replace cannot drop a column, so DROP VIEW and recreate it from 20260818100000 plus its grants (the code must be reverted first).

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
  p.dmc_submission_date                           as period_deadline,
  coalesce(timezone('Asia/Manila', d.submitted_at)::date < p.end_date, false) as submitted_early
from public.sa_payroll_dmcs d
left join public.employees       e on e.id = d.sa_id
left join public.payroll_periods p on p.id = d.payroll_period_id;
