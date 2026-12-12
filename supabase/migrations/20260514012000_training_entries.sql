-- Free-form training records per employee. Replaces the 4 hardcoded
-- supervisor_profiles columns (training_ewi_d1_date, training_ewi_d2_date,
-- training_bscc_date, training_csp_date) with a repeatable list so SAs +
-- guards can track training types that don't map to the supervisor
-- track (e.g. firearms cert, basic security course, first aid).
--
-- Backfill below preserves existing data from those 4 columns; the
-- columns themselves are dropped at the end of this migration.

CREATE TABLE IF NOT EXISTS public.employee_training_entries (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid        NOT NULL
                REFERENCES public.employees(id) ON DELETE CASCADE,
  name          text        NOT NULL,
  completed_date date,
  sort_order    int         NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid
);

CREATE INDEX IF NOT EXISTS idx_employee_training_entries_employee
  ON public.employee_training_entries (employee_id, sort_order, created_at);

ALTER TABLE public.employee_training_entries ENABLE ROW LEVEL SECURITY;

CREATE POLICY "employee_training_entries: authenticated read"
  ON public.employee_training_entries FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "employee_training_entries: admin write"
  ON public.employee_training_entries FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Backfill: each of the 4 hardcoded supervisor training columns
-- becomes a row in employee_training_entries if it had a date set.
INSERT INTO public.employee_training_entries (employee_id, name, completed_date, sort_order)
SELECT employee_id, 'EWI Training (D1)', training_ewi_d1_date, 1
FROM public.supervisor_profiles WHERE training_ewi_d1_date IS NOT NULL;

INSERT INTO public.employee_training_entries (employee_id, name, completed_date, sort_order)
SELECT employee_id, 'EWI Training (D2)', training_ewi_d2_date, 2
FROM public.supervisor_profiles WHERE training_ewi_d2_date IS NOT NULL;

INSERT INTO public.employee_training_entries (employee_id, name, completed_date, sort_order)
SELECT employee_id, 'BSCC', training_bscc_date, 3
FROM public.supervisor_profiles WHERE training_bscc_date IS NOT NULL;

INSERT INTO public.employee_training_entries (employee_id, name, completed_date, sort_order)
SELECT employee_id, 'CSP', training_csp_date, 4
FROM public.supervisor_profiles WHERE training_csp_date IS NOT NULL;

-- Drop the 4 hardcoded columns now that data is migrated.
ALTER TABLE public.supervisor_profiles
  DROP COLUMN IF EXISTS training_ewi_d1_date,
  DROP COLUMN IF EXISTS training_ewi_d2_date,
  DROP COLUMN IF EXISTS training_bscc_date,
  DROP COLUMN IF EXISTS training_csp_date;
