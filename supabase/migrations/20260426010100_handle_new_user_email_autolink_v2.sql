CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_emp_id uuid;
  v_emp_type text;
  v_roles text[];
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data ->> 'full_name');

  -- Prefer the row with the highest numeric guard_code (re-hires get larger codes).
  SELECT id, employee_type INTO v_emp_id, v_emp_type
  FROM public.employees
  WHERE LOWER(email) = LOWER(NEW.email)
    AND user_id IS NULL
    AND guard_code ~ '^[0-9]+$'
  ORDER BY (guard_code)::int DESC
  LIMIT 1;

  -- Fallback: any matching row (handles non-numeric / NULL codes).
  IF v_emp_id IS NULL THEN
    SELECT id, employee_type INTO v_emp_id, v_emp_type
    FROM public.employees
    WHERE LOWER(email) = LOWER(NEW.email) AND user_id IS NULL
    LIMIT 1;
  END IF;

  IF v_emp_id IS NOT NULL THEN
    v_roles := CASE v_emp_type
      WHEN 'sa'         THEN ARRAY['guard','supervisor','sa']
      WHEN 'supervisor' THEN ARRAY['guard','supervisor']
      ELSE                   ARRAY['guard']
    END;
    UPDATE public.employees SET user_id = NEW.id WHERE id = v_emp_id;
    UPDATE public.profiles  SET status = 'active', roles = v_roles WHERE id = NEW.id;
  END IF;

  RETURN NEW;
END;
$$;
