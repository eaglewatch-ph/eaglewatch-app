-- #2830: log_employee_status_change() (trigger trg_employees_status_audit) read auth.uid() bare. auth.uid() casts the JWT `sub` claim to uuid and raises
-- 22P02 (invalid_text_representation) when it is not one, so an UPDATE of employees.status aborted in a session carrying such a claim. The audit
-- row is now written with changed_by NULL instead (the table has no "untrusted" column; NULL is what a session with no claims already records), and
-- the audit trigger no longer aborts the change. Same guarded-cast pattern as 20261117100000_sa_territory_proposals.sql:649. NOT covered: a status
-- change between a terminal and a non-terminal status (resignation_status_is_terminal() differs) still aborts in resignation_actor() (#2910). Owner, SECURITY DEFINER, search_path and grants are
-- unchanged (CREATE OR REPLACE keeps the ACL; service_role only, 20260601140000).
CREATE OR REPLACE FUNCTION public.log_employee_status_change()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    BEGIN
      v_actor := auth.uid();
    EXCEPTION WHEN invalid_text_representation THEN
      v_actor := NULL;
    END;
    INSERT INTO public.employees_status_audit
      (employee_id, old_status, new_status, changed_by)
    VALUES
      (NEW.id, OLD.status, NEW.status, v_actor);
  END IF;
  RETURN NEW;
END;
$$;
