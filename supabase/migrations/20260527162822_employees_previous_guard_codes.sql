-- Add previous_guard_codes column to track reapplied guards' prior codes.
-- Populated from the May 27 2026 guards-profiling xls snapshot import.
-- When a guard reapplies, their new (higher) code becomes employees.guard_code
-- and the old code(s) get appended here so the profile can show employment history.

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS previous_guard_codes text[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS employees_previous_guard_codes_gin
  ON public.employees USING gin (previous_guard_codes);
