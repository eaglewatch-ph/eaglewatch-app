-- Add email column to employees and auto-link to auth users on signup.
--
-- After importing an employee CSV with email addresses, any future user
-- who signs in with a matching email will be automatically linked to
-- their employees row via the on_auth_user_created trigger, so they can
-- submit reports without admin intervention.

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS email text;

-- Fast case-insensitive lookup for linking.
CREATE INDEX IF NOT EXISTS employees_email_lower_idx
  ON public.employees (LOWER(email));

-- Extend the existing new-user trigger to also auto-link employees by email.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (
    NEW.id,
    NEW.email,
    NEW.raw_user_meta_data ->> 'full_name'
  );

  -- If an employees row exists with matching email and no linked account,
  -- bind it to this new auth user. Case-insensitive.
  UPDATE public.employees
    SET user_id = NEW.id
  WHERE LOWER(email) = LOWER(NEW.email)
    AND user_id IS NULL;

  RETURN NEW;
END;
$$;
