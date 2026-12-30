-- The weekly "DAR is on but nothing has been filed" notice can be switched off by each person (TS twin: OPTIONAL_NOTIFICATIONS).
-- Only the last entry is new.

CREATE OR REPLACE FUNCTION public.optional_notification_kinds()
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY[
    'vote_cast_disagree', 'request_cancelled', 'request_materialized', 'movement_discipline_case_filed',
    'movement_acknowledged', 'movement_approved_back_to_duty', 'movement_back_to_duty', 'dar.coverage_granted',
    'arrival_soundoff_reminder', 'training.exam_failed_final', 'training.invite_sent', 'training.onboarding_completed',
    'training.refresher_due', 'training.refresher_due_personal', 'training.guard_stuck_personal',
    'training.onboarding_completed_personal', 'training.retro_warning', 'website.lead_assigned',
    'critical_incident.assigned', 'critical_incident.owner_digest', 'idof.accounting_notice',
    'sa_payroll.open_duty_nudge', 'sa_payroll.unsubmitted_nudge', 'sa_payroll.correction_decided', 'sa_payroll.period_digest',
    'sa_payroll.day_flagged',
    'doc201.hard_copy_due_soon', 'doc201.hard_copy_due', 'doc201.hard_copy_overdue',
    'deployment_stats.weekly_digest', 'deployment_stats.weekly_digest_department',
    'dar.getting_started'
  ]::text[]
$$;
REVOKE EXECUTE ON FUNCTION public.optional_notification_kinds() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.optional_notification_kinds() TO authenticated, service_role;
