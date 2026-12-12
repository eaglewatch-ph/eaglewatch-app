-- RBTD return lifecycle (Phase 2): two new review_status values + AO↔RBTD link.
-- Purely additive. No row rewrites (the flagged/needs_review migration is PR3).

-- 1. Widen the review_status CHECK constraint with the two RBTD-only statuses.
alter table public.guard_movement_reports
  drop constraint if exists guard_movement_reports_review_status_check;

alter table public.guard_movement_reports
  add constraint guard_movement_reports_review_status_check
  check (review_status in (
    'pending', 'acknowledged', 'flagged', 'cancelled', 'withdrawn',
    'approved_back_to_duty', 'back_to_duty'
  ));

-- 2. AO ↔ RBTD linkage: on a back_to_duty RBTD row, point at the Assignment
--    Order that closed it. Nullable; cleared on AO cancellation.
alter table public.guard_movement_reports
  add column if not exists resulting_movement_id uuid
    references public.guard_movement_reports(id) on delete set null;

comment on column public.guard_movement_reports.resulting_movement_id is
  'For an RBTD row advanced to back_to_duty: the assignment_order movement that closed it (set by the AO-advance helper). NULL otherwise.';

-- Supports the AO-cancel reversal lookup (find the RBTD linked to a cancelled AO).
-- Partial: only the handful of back_to_duty rows ever carry a non-null link.
create index if not exists guard_movement_reports_resulting_movement_id_idx
  on public.guard_movement_reports (resulting_movement_id)
  where resulting_movement_id is not null;
