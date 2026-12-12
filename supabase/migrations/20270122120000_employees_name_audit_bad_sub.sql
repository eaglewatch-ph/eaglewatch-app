-- #3135: log_employee_name_change() (trigger trg_employees_name_audit) read auth.uid() bare. auth.uid() casts the JWT `sub` claim to uuid and raises
-- 22P02 (invalid_text_representation) when it is not one, so an UPDATE of an employee name part aborted in a session carrying such a claim. The audit
-- row is now written with changed_by NULL instead (the same choice as log_employee_status_change(), 20270116100300_employees_status_audit_bad_sub.sql),
-- and the audit trigger no longer aborts the change. Body copied verbatim from 20260604180001_employees_name_audit.sql; only the actor read changed.
-- Owner, SECURITY DEFINER, search_path and grants are unchanged (CREATE OR REPLACE keeps the ACL).
CREATE OR REPLACE FUNCTION public.log_employee_name_change()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid;
BEGIN
  IF NEW.first_name  IS DISTINCT FROM OLD.first_name
     OR NEW.middle_name IS DISTINCT FROM OLD.middle_name
     OR NEW.last_name   IS DISTINCT FROM OLD.last_name
     OR NEW.suffix      IS DISTINCT FROM OLD.suffix
     OR NEW.full_name   IS DISTINCT FROM OLD.full_name THEN
    BEGIN
      v_actor := auth.uid();
    EXCEPTION WHEN invalid_text_representation THEN
      v_actor := NULL;
    END;
    INSERT INTO public.employees_name_audit (
      employee_id,
      old_first_name,  new_first_name,
      old_middle_name, new_middle_name,
      old_last_name,   new_last_name,
      old_suffix,      new_suffix,
      old_full_name,   new_full_name,
      changed_by
    ) VALUES (
      NEW.id,
      OLD.first_name,  NEW.first_name,
      OLD.middle_name, NEW.middle_name,
      OLD.last_name,   NEW.last_name,
      OLD.suffix,      NEW.suffix,
      OLD.full_name,   NEW.full_name,
      v_actor
    );
  END IF;
  RETURN NEW;
END;
$$;
