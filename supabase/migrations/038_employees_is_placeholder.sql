ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS is_placeholder boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_employees_is_placeholder
  ON public.employees(is_placeholder) WHERE is_placeholder = true;
