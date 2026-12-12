-- ================================================================
-- Holiday calendar + holiday-specific IDOF staffing override.
--
-- Use case: Philippine clients sometimes mandate different guard
-- counts on regular holidays and special non-working days. Today the
-- IDOF ledger only carries DOW-keyed counts (sun_count..sat_count), so
-- Christmas and Independence Day always inherit the count for the day
-- of week they fall on — wrong when the client orders 2 guards on
-- holidays regardless of weekday.
--
-- Schema:
--   1. `holidays` — admin-curated calendar of PH (and per-client) holidays
--   2. `idof_entries.holiday_count` — per-IDOF holiday override; when a
--      date matches a holiday row, this count is used instead of the
--      DOW count. Multi-line summed + signed, same as DOW counts.
-- ================================================================

CREATE TABLE IF NOT EXISTS public.holidays (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  date        date        NOT NULL,
  name        text        NOT NULL,
  -- 'regular'  = legally regular holiday (e.g., Christmas, Easter)
  -- 'special'  = special non-working day
  -- 'local'    = client-specific or local (per-store)
  type        text        NOT NULL CHECK (type IN ('regular', 'special', 'local')),
  -- Optional client scope. NULL = applies to all clients.
  client_id   uuid        REFERENCES public.clients(id) ON DELETE CASCADE,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid        REFERENCES auth.users(id),
  -- Same date can exist as a regular holiday AND a per-client override;
  -- but never duplicate (date, type, client_id).
  UNIQUE (date, type, client_id)
);

CREATE INDEX IF NOT EXISTS idx_holidays_date ON public.holidays(date);
CREATE INDEX IF NOT EXISTS idx_holidays_client_id ON public.holidays(client_id) WHERE client_id IS NOT NULL;

ALTER TABLE public.holidays ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "holidays: authenticated read" ON public.holidays;
CREATE POLICY "holidays: authenticated read"
  ON public.holidays FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "holidays: admin write" ON public.holidays;
CREATE POLICY "holidays: admin write"
  ON public.holidays FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- IDOF override: NULL means "fall back to DOW count" (current behaviour).
ALTER TABLE public.idof_entries
  ADD COLUMN IF NOT EXISTS holiday_count integer;

ALTER TABLE public.idof_entries
  DROP CONSTRAINT IF EXISTS idof_entries_holiday_count_nonneg;
ALTER TABLE public.idof_entries
  ADD CONSTRAINT idof_entries_holiday_count_nonneg
  CHECK (holiday_count IS NULL OR holiday_count >= 0);
