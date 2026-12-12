-- One physical guard often has more than one Google account (personal +
-- company). The single employees.user_id column already covers the
-- "primary" auth user; this array column claims any additional auth users
-- so they don't sit forever on Manage Users → Unlinked accounts.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS linked_user_ids uuid[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS employees_linked_user_ids_gin_idx
  ON public.employees USING gin (linked_user_ids);

-- INVARIANT: this trigger MUST NOT modify employees.status. Linking a
-- Google account to an employee never changes onboarding state — see
-- migration 20260427080000_restore_migrated_guards_status.sql for the
-- regression that prompted this rule.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email      text := LOWER(NEW.email);
  v_emp_id     uuid;
  v_emp_type   text;
  v_emp_user   uuid;
  v_roles      text[];
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data ->> 'full_name');

  SELECT id, employee_type, user_id INTO v_emp_id, v_emp_type, v_emp_user
  FROM public.employees
  WHERE (LOWER(email) = v_email
         OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email))
    AND guard_code ~ '^[0-9]+$'
  ORDER BY (guard_code)::int DESC
  LIMIT 1;

  IF v_emp_id IS NULL THEN
    SELECT id, employee_type, user_id INTO v_emp_id, v_emp_type, v_emp_user
    FROM public.employees
    WHERE LOWER(email) = v_email
       OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email)
    LIMIT 1;
  END IF;

  IF v_emp_id IS NOT NULL THEN
    v_roles := CASE v_emp_type
      WHEN 'sa'         THEN ARRAY['guard','supervisor','sa']
      WHEN 'supervisor' THEN ARRAY['guard','supervisor']
      ELSE                   ARRAY['guard']
    END;

    IF v_emp_user IS NULL THEN
      UPDATE public.employees SET user_id = NEW.id WHERE id = v_emp_id;
    ELSIF v_emp_user <> NEW.id THEN
      UPDATE public.employees
         SET linked_user_ids = array_append(linked_user_ids, NEW.id)
       WHERE id = v_emp_id
         AND NOT (NEW.id = ANY(linked_user_ids));
    END IF;

    UPDATE public.profiles SET status = 'active', roles = v_roles WHERE id = NEW.id;
  END IF;

  RETURN NEW;
END;
$$;
