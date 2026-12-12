-- Flagged/Needs-Review split (Phase 3): add the needs_review holding state.
-- Additive only (no row changes here — the flagged-row backfill is a separate,
-- gated migration: 20260601_100100_flagged_split_backfill.sql).
alter table public.guard_movement_reports
  drop constraint if exists guard_movement_reports_review_status_check;

alter table public.guard_movement_reports
  add constraint guard_movement_reports_review_status_check
  check (review_status in (
    'pending', 'needs_review', 'acknowledged', 'flagged', 'cancelled', 'withdrawn',
    'approved_back_to_duty', 'back_to_duty'
  ));
