-- profiles & employees both have admin-only WRITE policies, so the user-side
-- submit actions were silently writing zero rows. These SECURITY DEFINER RPCs
-- bypass RLS but enforce ownership inside the function body so an authenticated
-- user can only modify their own profile / their own linked employees row.

CREATE OR REPLACE FUNCTION public.submit_profile_setup(
  p_guard_code     text,
  p_first_name     text,
  p_middle_name    text,
  p_last_name      text,
  p_suffix         text,
  p_contact_number text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  UPDATE public.profiles
     SET guard_code_input          = NULLIF(TRIM(p_guard_code), ''),
         first_name                = NULLIF(TRIM(p_first_name), ''),
         middle_name               = NULLIF(TRIM(p_middle_name), ''),
         last_name                 = NULLIF(TRIM(p_last_name), ''),
         suffix                    = NULLIF(TRIM(p_suffix), ''),
         contact_number            = NULLIF(TRIM(p_contact_number), ''),
         profile_form_submitted_at = NOW()
   WHERE id = auth.uid();
END;
$$;
REVOKE ALL ON FUNCTION public.submit_profile_setup(text, text, text, text, text, text) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.submit_profile_setup(text, text, text, text, text, text) TO authenticated;


CREATE OR REPLACE FUNCTION public.submit_accessibility_report(
  p_employee_id               uuid,
  p_contact_number            text,
  p_civil_status              text,
  p_address_line_1            text,
  p_address_line_2            text,
  p_city                      text,
  p_mode_of_transportation    text,
  p_travel_time_to_detachment text,
  p_travel_time_home          text,
  p_children_visit_frequency  text,
  p_spouse_visit_frequency    text,
  p_had_changes               boolean,
  p_changed_fields            text[]
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp record;
  v_id  uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT id, user_id, linked_user_ids INTO v_emp
    FROM public.employees WHERE id = p_employee_id;
  IF v_emp.id IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;
  IF v_emp.user_id IS DISTINCT FROM v_uid
     AND NOT (v_uid = ANY(COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) THEN
    RAISE EXCEPTION 'Not authorized for this employee';
  END IF;

  IF p_had_changes THEN
    UPDATE public.employees
       SET contact_number            = NULLIF(TRIM(p_contact_number), ''),
           civil_status              = NULLIF(TRIM(p_civil_status), ''),
           street                    = NULLIF(TRIM(p_address_line_1), ''),
           barangay                  = NULLIF(TRIM(p_address_line_2), ''),
           city                      = NULLIF(TRIM(p_city), ''),
           mode_of_transportation    = NULLIF(TRIM(p_mode_of_transportation), ''),
           travel_time_to_detachment = NULLIF(TRIM(p_travel_time_to_detachment), ''),
           travel_time_home          = NULLIF(TRIM(p_travel_time_home), ''),
           children_visit_frequency  = NULLIF(TRIM(p_children_visit_frequency), ''),
           spouse_visit_frequency    = NULLIF(TRIM(p_spouse_visit_frequency), '')
     WHERE id = p_employee_id;
  END IF;

  INSERT INTO public.accessibility_reports (
    employee_id, submitted_by,
    contact_number, civil_status,
    address_line_1, address_line_2, city,
    mode_of_transportation,
    travel_time_to_detachment, travel_time_home,
    children_visit_frequency, spouse_visit_frequency,
    had_changes, changed_fields
  ) VALUES (
    p_employee_id, v_uid,
    NULLIF(TRIM(p_contact_number), ''),
    NULLIF(TRIM(p_civil_status), ''),
    NULLIF(TRIM(p_address_line_1), ''),
    NULLIF(TRIM(p_address_line_2), ''),
    NULLIF(TRIM(p_city), ''),
    NULLIF(TRIM(p_mode_of_transportation), ''),
    NULLIF(TRIM(p_travel_time_to_detachment), ''),
    NULLIF(TRIM(p_travel_time_home), ''),
    NULLIF(TRIM(p_children_visit_frequency), ''),
    NULLIF(TRIM(p_spouse_visit_frequency), ''),
    p_had_changes,
    COALESCE(p_changed_fields, '{}'::text[])
  ) RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]) TO authenticated;
