-- Allow a guard to register more than one email address (e.g. personal Gmail
-- + company eaglewatch.com.ph) so any of them auto-links the user account on
-- first sign-in. The primary `email` column stays as the canonical / display
-- value; `emails` holds extras and is checked in addition during auto-link.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS emails text[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS employees_emails_gin_idx
  ON public.employees USING gin (emails);

-- Update the auth trigger so it scans the primary email *and* the extras.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email      text := LOWER(NEW.email);
  v_emp_id     uuid;
  v_emp_type   text;
  v_roles      text[];
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data ->> 'full_name');

  -- Prefer the row with the highest numeric guard_code (re-hires get larger codes).
  SELECT id, employee_type INTO v_emp_id, v_emp_type
  FROM public.employees
  WHERE (LOWER(email) = v_email
         OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email))
    AND user_id IS NULL
    AND guard_code ~ '^[0-9]+$'
  ORDER BY (guard_code)::int DESC
  LIMIT 1;

  IF v_emp_id IS NULL THEN
    SELECT id, employee_type INTO v_emp_id, v_emp_type
    FROM public.employees
    WHERE (LOWER(email) = v_email
           OR EXISTS (SELECT 1 FROM unnest(emails) AS e WHERE LOWER(e) = v_email))
      AND user_id IS NULL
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
