-- Indexes for Supervisor Portal roster "latest row per guard" lookups.
-- Without these, roster wave 2 scans the whole table to find the most
-- recent 3rd-day / back-to-duty entry per guard.

CREATE INDEX IF NOT EXISTS idx_leave_3rd_day_status_guard
  ON public.leave_3rd_day_status (guard_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_back_to_duty_requests_guard
  ON public.back_to_duty_requests (guard_id, created_at DESC);
