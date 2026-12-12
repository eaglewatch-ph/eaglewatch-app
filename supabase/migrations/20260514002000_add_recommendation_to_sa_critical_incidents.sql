-- Recommendation = SA's suggested follow-up after the incident
-- (procedural change, training, escalation, etc.). Distinct from
-- Actions Taken which is what was already done. Nullable to preserve
-- existing rows; form-level required for new submissions.

alter table public.sa_critical_incidents
  add column if not exists recommendation text;

comment on column public.sa_critical_incidents.recommendation is 'SA recommendation / suggested follow-up. Required at form-submission time only.';
