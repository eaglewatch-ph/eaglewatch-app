-- 20260603_150000_review_status_borrowed.sql
-- Spec B B2: add 'borrowed' review_status (parallels A2's 'deployed') + returned_at.
-- 'borrowed' holds confirmed active loans; returned_at (nullable) distinguishes
-- Active (NULL) vs Returned. Additive-only widen, like the deployed migration.
alter table public.guard_movement_reports
  drop constraint if exists guard_movement_reports_review_status_check;

alter table public.guard_movement_reports
  add constraint guard_movement_reports_review_status_check
  check (review_status in (
    'pending', 'needs_review', 'acknowledged', 'flagged', 'cancelled', 'withdrawn',
    'approved_back_to_duty', 'back_to_duty', 'deployed', 'borrowed'
  ));

alter table public.guard_movement_reports
  add column if not exists returned_at timestamptz;
