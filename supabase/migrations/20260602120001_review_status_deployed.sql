-- Spec A (A2): add the 'deployed' review_status — the single OUTPUT state for an
-- applied Assignment Order (a guard put ON duty). ADDITIVE ONLY (no rows change)
-- so it is safe to apply to the live DB ahead of the A2 UI shipping. The
-- one-time backfill of historical applied AOs is a SEPARATE, gated migration
-- (20260602_120100_deployed_backfill.sql) applied only when A2 merges.
-- movement_type / review_status are independent (no composite CHECK), so an
-- assignment_order row may carry it.
alter table public.guard_movement_reports
  drop constraint if exists guard_movement_reports_review_status_check;

alter table public.guard_movement_reports
  add constraint guard_movement_reports_review_status_check
  check (review_status in (
    'pending', 'needs_review', 'acknowledged', 'flagged', 'cancelled', 'withdrawn',
    'approved_back_to_duty', 'back_to_duty', 'deployed'
  ));
