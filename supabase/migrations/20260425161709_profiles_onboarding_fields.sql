-- Add per-user onboarding fields captured by the first-login form.
-- These are user-supplied values used to attempt 3-field matching against
-- employees (last_name + guard_code + contact_number). They remain on the
-- profile even after a successful link so admins can see what the user typed.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS first_name        text,
  ADD COLUMN IF NOT EXISTS last_name         text,
  ADD COLUMN IF NOT EXISTS contact_number    text,
  ADD COLUMN IF NOT EXISTS guard_code_input  text;

-- Sort key for the admin Manage Users tables.
CREATE INDEX IF NOT EXISTS profiles_last_name_lower_idx
  ON public.profiles (LOWER(last_name));

-- Allow each user to read their own profile (already covered by
-- authenticated_read_all, but keep explicit for clarity if that policy
-- is ever tightened).

-- Onboarding RPC: callable by any authenticated user. Atomically updates
-- the user's own profile with form input and, if the 3-field match finds
-- a free employee row, links it and promotes the profile to active with
-- the right roles. Anything else leaves status='pending'.
CREATE OR REPLACE FUNCTION public.submit_onboarding(
  p_last_name       text,
  p_first_name      text,
  p_guard_code      text,
  p_contact_number  text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id   uuid := auth.uid();
  v_email     text;
  v_emp_id    uuid;
  v_emp_type  text;
  v_roles     text[];
  v_status    text;
  v_last      text := trim(p_last_name);
  v_first     text := trim(p_first_name);
  v_code      text := trim(p_guard_code);
  v_contact   text := trim(p_contact_number);
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF length(v_last) = 0
     OR length(v_first) = 0
     OR length(v_code) = 0
     OR length(v_contact) = 0 THEN
    RAISE EXCEPTION 'All fields are required';
  END IF;

  SELECT email INTO v_email
    FROM public.profiles
    WHERE id = v_user_id;

  -- 3-field match: case-insensitive last_name, exact guard_code + contact.
  -- Only match unlinked employee rows.
  SELECT id, employee_type
    INTO v_emp_id, v_emp_type
    FROM public.employees
    WHERE LOWER(last_name) = LOWER(v_last)
      AND guard_code      = v_code
      AND contact_number  = v_contact
      AND user_id IS NULL
    LIMIT 1;

  IF v_emp_id IS NOT NULL THEN
    UPDATE public.employees
       SET user_id = v_user_id,
           email   = v_email
     WHERE id = v_emp_id;

    v_status := 'active';
    IF v_emp_type = 'sa' THEN
      v_roles := ARRAY['guard','supervisor','sa']::text[];
    ELSIF v_emp_type = 'supervisor' THEN
      v_roles := ARRAY['guard','supervisor']::text[];
    ELSE
      v_roles := ARRAY['guard']::text[];
    END IF;
  ELSE
    v_status := 'pending';
    v_roles  := ARRAY[]::text[];
  END IF;

  UPDATE public.profiles
     SET first_name       = v_first,
         last_name        = v_last,
         contact_number   = v_contact,
         guard_code_input = v_code,
         full_name        = v_last || ', ' || v_first,
         status           = v_status,
         roles            = v_roles
   WHERE id = v_user_id;

  RETURN jsonb_build_object(
    'linked', v_emp_id IS NOT NULL,
    'status', v_status,
    'roles',  to_jsonb(v_roles)
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.submit_onboarding(text, text, text, text) TO authenticated;
