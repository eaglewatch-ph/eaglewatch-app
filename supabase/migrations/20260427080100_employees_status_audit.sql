-- Audit log for employees.status changes. We added this after a regression
-- where 11 CSV-migrated guards drifted from 'on_duty' to 'new_guard' with
-- no obvious code path responsible. Every UPDATE that changes status now
-- records actor (auth.uid()), old/new value, and timestamp so the next
-- regression is traceable.
CREATE TABLE IF NOT EXISTS public.employees_status_audit (
  id          bigserial PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  old_status  text,
  new_status  text,
  changed_by  uuid,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS employees_status_audit_emp_idx
  ON public.employees_status_audit (employee_id, changed_at DESC);

CREATE OR REPLACE FUNCTION public.log_employee_status_change()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO public.employees_status_audit
      (employee_id, old_status, new_status, changed_by)
    VALUES
      (NEW.id, OLD.status, NEW.status, auth.uid());
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_employees_status_audit ON public.employees;
CREATE TRIGGER trg_employees_status_audit
  AFTER UPDATE OF status ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.log_employee_status_change();

ALTER TABLE public.employees_status_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "employees_status_audit: admin select" ON public.employees_status_audit;
CREATE POLICY "employees_status_audit: admin select"
  ON public.employees_status_audit FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
