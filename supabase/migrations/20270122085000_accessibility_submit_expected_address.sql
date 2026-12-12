-- 20270122085000_accessibility_submit_expected_address.sql
--
-- F6 PR 2 (R4-B2): the filing RPC refuses an address edit made on a stale read. The action reads the employee row, then calls submit_accessibility_report, which locks
-- the row only later: an admin edit of the address committed in between used to be overwritten (or mixed with the guard's edit). The action now also sends the
-- address it RENDERED to the guard (p_expected_line_1 / p_expected_line_2 / p_expected_city); after the row lock, when no address case is open, expected values were
-- sent and the report lists an address key as changed, each sent expected value must equal the locked row's street / barangay / city (same trim, NULL as ''), else
-- 'The form changed. Refresh the page and try again.' and nothing is written. A caller that sends no expected values (the app live today) behaves exactly as before.
--
-- Body = 20270120120200_accessibility_address_check.sql section 6 (same SECURITY DEFINER, search_path, lock_timeout, lock order: shared option_list advisory lock,
-- linked profiles, then the employee row FOR NO KEY UPDATE) plus the three trailing DEFAULT NULL parameters, the check marked "R4-B2" below and the NULL-safe ownership test marked "R5-B1".
--
-- ORDER. NOT apply-after-deploy: owner click BEFORE the merge. Backward compatible: the live app calls the 13-argument form by named arguments, which the 16-argument
-- function (defaults NULL) accepts. The 13-argument function is dropped in this file (a second overload would make those calls ambiguous).
--
-- VERIFY AFTER APPLYING (read-only):
--   select oid::regprocedure, prosecdef, proconfig, proacl from pg_proc where proname = 'submit_accessibility_report';
--       -- ONE row, 16 arguments, prosecdef true, proconfig {search_path=public,lock_timeout=5s}, proacl without PUBLIC / anon
--   select has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE') from pg_proc p where proname = 'submit_accessibility_report';   -- false, true
--   select prosrc like '%R4-B2%' from pg_proc where proname = 'submit_accessibility_report';   -- true
--
-- ROLLBACK (owner's go only): re-create the 13-argument function from 20270120120200_accessibility_address_check.sql section 6 and drop the 16-argument one;
--   revert PR 2's action code first (it sends the expected values).

DO $drop$
BEGIN
  DROP FUNCTION IF EXISTS public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]);
END
$drop$;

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
  p_changed_fields            text[],
  p_expected_line_1           text DEFAULT NULL,
  p_expected_line_2           text DEFAULT NULL,
  p_expected_city             text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp record;
  v_id  uuid;
  v_cf  text[];
  v_had boolean;
  v_cfg jsonb;
  v_bad record;
  v_civil text;
  v_case uuid;
  v_at timestamptz;
  v_pids uuid[];
  v_pids2 uuid[];
  -- the whitespace set of JavaScript's String.prototype.trim() (the action's norm()), because btrim() / TRIM() with one argument strip only spaces: a tab- or newline-only
  -- answer must be as empty here as it is there (#2595 R4-B1)
  -- spelled with chr() so the file holds no backslash-u escape: the migration tool decodes those, and the applied text would differ from the approved file
  v_ws text := chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- F6: the shared option-list lock first, always (an employees UPDATE OF city and the report INSERT fire the option-list statement trigger that takes it, and
  -- option_list_rename takes it EXCLUSIVE before it updates employees): the same order as every other writer, so no inversion with the row lock below
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));

  -- F6 R2-B3: the linked login profiles BEFORE the employee row, the order of reset_profile_setup, link_account_to_employee and the supervisor decisions (the actor's
  -- profile FOR SHARE, then the employee rows): the report INSERT's bump_last_accessibility trigger updates those profiles after the employee row is held, so taking the
  -- row first would deadlock against a decision by this same guard (a supervisor filing their own update while reviewing another guard's). The ids are read unlocked,
  -- only for a caller who holds the row; the row lock below re-reads them and refuses when the set moved in between.
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_pids
    FROM public.employees pe, unnest(array_prepend(pe.user_id, COALESCE(pe.linked_user_ids, '{}'::uuid[]))) x
   WHERE pe.id = p_employee_id AND x IS NOT NULL;
  IF v_uid = ANY (COALESCE(v_pids, '{}'::uuid[])) THEN
    PERFORM 1 FROM public.profiles pr WHERE pr.id = ANY (v_pids) ORDER BY pr.id FOR NO KEY UPDATE;
  END IF;

  -- the ownership read IS the lock (FOR NO KEY UPDATE: the same lock the roster import takes, which does not queue the guard's other inserts): either this
  -- report or an import chunk that holds the row commits first and the other then reads the committed result
  SELECT id, user_id, linked_user_ids, contact_number, civil_status, street, barangay, city, mode_of_transportation,
         travel_time_to_detachment, travel_time_home, children_visit_frequency, spouse_visit_frequency INTO v_emp
    FROM public.employees WHERE id = p_employee_id
     FOR NO KEY UPDATE;
  IF v_emp.id IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;
  -- R5-B1: a positively TRUE match is required. A NULL element in linked_user_ids makes `v_uid = ANY (...)` NULL when nothing matches, and NOT NULL is NULL, which would skip the refusal.
  IF (v_emp.user_id IS NOT DISTINCT FROM v_uid
      OR v_uid = ANY (COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) IS NOT TRUE THEN
    RAISE EXCEPTION 'Not authorized for this employee';
  END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_pids2
    FROM unnest(array_prepend(v_emp.user_id, COALESCE(v_emp.linked_user_ids, '{}'::uuid[]))) x WHERE x IS NOT NULL;
  IF v_pids2 IS DISTINCT FROM v_pids THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;

  -- F6: while HR has an OPEN address case for this guard the address cannot change from the form (a locked or stale form, or a replayed post): the three posted
  -- address arguments become NULL ("not asked"), so the locked values stand and the keys are never listed as changed; they are also exempt from the Required
  -- check below. The row lock above makes the read exact: every decision writer takes the same row lock first.
  SELECT c.id INTO v_case FROM public.accessibility_address_cases c WHERE c.employee_id = p_employee_id AND c.status = 'open';
  IF v_case IS NOT NULL THEN
    p_address_line_1 := NULL; p_address_line_2 := NULL; p_city := NULL;
  END IF;

  -- R4-B2: the form this guard saw showed the address in p_expected_*. With no open case, a report that lists an address key as changed is written over the LOCKED row,
  -- so the locked address must still be the one the form showed (an admin edit committed since the action read it would be lost, or mixed with the guard's edit).
  -- Only the expected values that were sent are compared, trimmed like the stored value, NULL as ''; no expected value (the app live before this file) = no check.
  IF v_case IS NULL
     AND (p_expected_line_1 IS NOT NULL OR p_expected_line_2 IS NOT NULL OR p_expected_city IS NOT NULL)
     AND COALESCE(p_changed_fields, ARRAY[]::text[]) && ARRAY['address_line_1', 'address_line_2', 'city'] THEN
    IF (p_expected_line_1 IS NOT NULL AND btrim(COALESCE(v_emp.street, ''), v_ws) IS DISTINCT FROM btrim(p_expected_line_1, v_ws))
       OR (p_expected_line_2 IS NOT NULL AND btrim(COALESCE(v_emp.barangay, ''), v_ws) IS DISTINCT FROM btrim(p_expected_line_2, v_ws))
       OR (p_expected_city IS NOT NULL AND btrim(COALESCE(v_emp.city, ''), v_ws) IS DISTINCT FROM btrim(p_expected_city, v_ws)) THEN
      RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
    END IF;
  END IF;

  -- the roster import writes only contact_number and civil_status on an existing row, so only those can have changed under the guard's open form: for
  -- those two fields the LOCKED row decides whether the report lists them (differs from the submitted value: listed and written, so the guard's
  -- confirmation wins; equal: not listed, whatever the form computed). Other fields in the caller's list are untouched. NULL elements are dropped first (they would make
  -- the ANY tests below NULL and skip the recompute).
  v_cf := array_remove(COALESCE(p_changed_fields, ARRAY[]::text[]), NULL);

  -- Required answers are judged on the EFFECTIVE value: what the guard sent, or the LOCKED row's value when the argument is NULL ("not asked"), with '' (and blanks)
  -- empty. The action's own check read the settings and the row earlier, so a Required change or an admin edit committed since must not let an empty answer be filed.
  -- Status per key = the saved settings' status, else the built-in form's (the same defaults as lib/accessibility/form-settings.ts: every field Required except Line 2),
  -- so it also holds before the first settings save. Contact number and civil status are always Required. The follow-up questions count only when the civil status
  -- asks them. Same refusal sentence as the action's stale-form refusal (the label is the saved one, else the built-in).
  SELECT s.settings INTO v_cfg FROM public.accessibility_form_settings s WHERE s.id;
  v_civil := btrim(COALESCE(p_civil_status, v_emp.civil_status, ''), v_ws);

  -- #2578: the form rules hold inside the filing transaction, so a call made outside the form cannot get round them. The two LOCKED questions (contact number,
  -- civil status) are always on the form, so they must be sent. A key the saved settings mark Hidden is not on the form, so it must arrive as NULL ("not asked"):
  -- a value for it is refused, nothing is written and the admin's value stands (owner decision 2026-11-24, the action's rule 4 and its sentence). The one value
  -- the form always sends for a hidden key is the '' it posts for a follow-up question the civil status does not ask: that blank is allowed.
  IF p_contact_number IS NULL OR p_civil_status IS NULL THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
        ('address_line_1', p_address_line_1 IS NOT NULL),
        ('address_line_2', p_address_line_2 IS NOT NULL),
        ('city', p_city IS NOT NULL),
        ('mode_of_transportation', p_mode_of_transportation IS NOT NULL),
        ('travel_time_to_detachment', p_travel_time_to_detachment IS NOT NULL),
        ('travel_time_home', p_travel_time_home IS NOT NULL),
        ('children_visit_frequency', p_children_visit_frequency IS NOT NULL
           AND NOT (v_civil NOT IN ('married', 'separated') AND btrim(p_children_visit_frequency, v_ws) = '')),
        ('spouse_visit_frequency', p_spouse_visit_frequency IS NOT NULL
           AND NOT (v_civil <> 'married' AND btrim(p_spouse_visit_frequency, v_ws) = ''))
    ) AS h(k, sent)
     WHERE h.sent AND v_cfg -> 'fields' -> h.k ->> 'status' = 'hidden'
  ) THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and try again.';
  END IF;

  -- an address key the report does not list as changed records the LOCKED row's value, never the posted copy: another filing may have saved a different address
  -- between this form's read and the row lock, and the check below reads the saved address back from the same row, so the two records must agree. Resolved BEFORE the
  -- Required check, so a street or city cleared since the form loaded is judged as the blank it is (the same refusal), not as the populated copy that is then dropped
  IF NOT 'address_line_1' = ANY (v_cf) THEN p_address_line_1 := v_emp.street; END IF;
  IF NOT 'address_line_2' = ANY (v_cf) THEN p_address_line_2 := v_emp.barangay; END IF;
  IF NOT 'city' = ANY (v_cf) THEN p_city := v_emp.city; END IF;

  SELECT t.k, COALESCE(NULLIF(v_cfg -> 'fields' -> t.k ->> 'label', ''), t.label) AS label INTO v_bad
    FROM (VALUES
        ('contact_number', btrim(COALESCE(p_contact_number, v_emp.contact_number), v_ws), true, 'required', 'Contact Number'),
        ('civil_status', btrim(COALESCE(p_civil_status, v_emp.civil_status), v_ws), true, 'required', 'Civil Status'),
        ('address_line_1', btrim(COALESCE(p_address_line_1, v_emp.street), v_ws), v_case IS NULL, 'required', 'Line 1'),
        ('address_line_2', btrim(COALESCE(p_address_line_2, v_emp.barangay), v_ws), v_case IS NULL, 'optional', 'Line 2'),
        ('city', btrim(COALESCE(p_city, v_emp.city), v_ws), v_case IS NULL, 'required', 'City'),
        ('mode_of_transportation', btrim(COALESCE(p_mode_of_transportation, v_emp.mode_of_transportation), v_ws), true, 'required', 'Mode of Transportation'),
        ('travel_time_to_detachment', btrim(COALESCE(p_travel_time_to_detachment, v_emp.travel_time_to_detachment), v_ws), true, 'required', 'Going to Detachment'),
        ('travel_time_home', btrim(COALESCE(p_travel_time_home, v_emp.travel_time_home), v_ws), true, 'required', 'Going back Home'),
        ('children_visit_frequency', btrim(COALESCE(p_children_visit_frequency, v_emp.children_visit_frequency), v_ws), v_civil IN ('married', 'separated'), 'required', 'Gaano kadalas nakikita ang mga anak?'),
        ('spouse_visit_frequency', btrim(COALESCE(p_spouse_visit_frequency, v_emp.spouse_visit_frequency), v_ws), v_civil = 'married', 'required', 'Gaano kadalas nakikita ang asawa?')
    ) AS t(k, answer, asked, dflt, label)
   WHERE t.asked AND COALESCE(t.answer, '') = ''
     AND COALESCE(v_cfg -> 'fields' -> t.k ->> 'status', t.dflt) = 'required'
   LIMIT 1;
  IF v_bad.k IS NOT NULL THEN
    RAISE EXCEPTION 'The form changed. Refresh the page and fill in %.', v_bad.label;
  END IF;

  -- a value sent as NULL means "the form did not ask for this field" (hidden, or not on the form the guard saw): the LOCKED row's value stands, in the table and in the
  -- report, and the key is never listed as changed. The action never sends a stored value for such a field, so an admin edit committed after the form loaded is not
  -- overwritten or recorded stale. A field the form asked for is sent as text ('' = cleared), never NULL.
  IF p_contact_number            IS NULL THEN v_cf := array_remove(v_cf, 'contact_number');            p_contact_number            := v_emp.contact_number; END IF;
  IF p_civil_status              IS NULL THEN v_cf := array_remove(v_cf, 'civil_status');              p_civil_status              := v_emp.civil_status; END IF;
  IF p_address_line_1            IS NULL THEN v_cf := array_remove(v_cf, 'address_line_1');            p_address_line_1            := v_emp.street; END IF;
  IF p_address_line_2            IS NULL THEN v_cf := array_remove(v_cf, 'address_line_2');            p_address_line_2            := v_emp.barangay; END IF;
  IF p_city                      IS NULL THEN v_cf := array_remove(v_cf, 'city');                      p_city                      := v_emp.city; END IF;
  IF p_mode_of_transportation    IS NULL THEN v_cf := array_remove(v_cf, 'mode_of_transportation');    p_mode_of_transportation    := v_emp.mode_of_transportation; END IF;
  IF p_travel_time_to_detachment IS NULL THEN v_cf := array_remove(v_cf, 'travel_time_to_detachment'); p_travel_time_to_detachment := v_emp.travel_time_to_detachment; END IF;
  IF p_travel_time_home          IS NULL THEN v_cf := array_remove(v_cf, 'travel_time_home');          p_travel_time_home          := v_emp.travel_time_home; END IF;
  IF p_children_visit_frequency  IS NULL THEN v_cf := array_remove(v_cf, 'children_visit_frequency');  p_children_visit_frequency  := v_emp.children_visit_frequency; END IF;
  IF p_spouse_visit_frequency    IS NULL THEN v_cf := array_remove(v_cf, 'spouse_visit_frequency');    p_spouse_visit_frequency    := v_emp.spouse_visit_frequency; END IF;

  IF btrim(COALESCE(v_emp.contact_number, ''), v_ws) IS DISTINCT FROM btrim(COALESCE(p_contact_number, ''), v_ws) THEN
    IF NOT 'contact_number' = ANY (v_cf) THEN v_cf := v_cf || 'contact_number'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'contact_number'); END IF;
  IF btrim(COALESCE(v_emp.civil_status, ''), v_ws) IS DISTINCT FROM btrim(COALESCE(p_civil_status, ''), v_ws) THEN
    IF NOT 'civil_status' = ANY (v_cf) THEN v_cf := v_cf || 'civil_status'::text; END IF;
  ELSE v_cf := array_remove(v_cf, 'civil_status'); END IF;
  v_had := cardinality(v_cf) > 0;

  IF v_had THEN
    -- only the fields the report lists are written (the caller's, plus the two the locked row disagreed on), each from its own form value: never the
    -- rest of the form over an edit that committed between the form's read and this lock
    UPDATE public.employees
       SET contact_number            = CASE WHEN 'contact_number' = ANY (v_cf) THEN NULLIF(btrim(p_contact_number, v_ws), '') ELSE contact_number END,
           civil_status              = CASE WHEN 'civil_status' = ANY (v_cf) THEN NULLIF(btrim(p_civil_status, v_ws), '') ELSE civil_status END,
           street                    = CASE WHEN 'address_line_1' = ANY (v_cf) THEN NULLIF(btrim(p_address_line_1, v_ws), '') ELSE street END,
           barangay                  = CASE WHEN 'address_line_2' = ANY (v_cf) THEN NULLIF(btrim(p_address_line_2, v_ws), '') ELSE barangay END,
           city                      = CASE WHEN 'city' = ANY (v_cf) THEN NULLIF(btrim(p_city, v_ws), '') ELSE city END,
           mode_of_transportation    = CASE WHEN 'mode_of_transportation' = ANY (v_cf) THEN NULLIF(btrim(p_mode_of_transportation, v_ws), '') ELSE mode_of_transportation END,
           travel_time_to_detachment = CASE WHEN 'travel_time_to_detachment' = ANY (v_cf) THEN NULLIF(btrim(p_travel_time_to_detachment, v_ws), '') ELSE travel_time_to_detachment END,
           travel_time_home          = CASE WHEN 'travel_time_home' = ANY (v_cf) THEN NULLIF(btrim(p_travel_time_home, v_ws), '') ELSE travel_time_home END,
           children_visit_frequency  = CASE WHEN 'children_visit_frequency' = ANY (v_cf) THEN NULLIF(btrim(p_children_visit_frequency, v_ws), '') ELSE children_visit_frequency END,
           spouse_visit_frequency    = CASE WHEN 'spouse_visit_frequency' = ANY (v_cf) THEN NULLIF(btrim(p_spouse_visit_frequency, v_ws), '') ELSE spouse_visit_frequency END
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
    NULLIF(btrim(p_contact_number, v_ws), ''),
    NULLIF(btrim(p_civil_status, v_ws), ''),
    NULLIF(btrim(p_address_line_1, v_ws), ''),
    NULLIF(btrim(p_address_line_2, v_ws), ''),
    NULLIF(btrim(p_city, v_ws), ''),
    NULLIF(btrim(p_mode_of_transportation, v_ws), ''),
    NULLIF(btrim(p_travel_time_to_detachment, v_ws), ''),
    NULLIF(btrim(p_travel_time_home, v_ws), ''),
    NULLIF(btrim(p_children_visit_frequency, v_ws), ''),
    NULLIF(btrim(p_spouse_visit_frequency, v_ws), ''),
    v_had,
    v_cf
  ) RETURNING id, submitted_at INTO v_id, v_at;

  -- F6: the check row, in the same transaction; v_emp still holds the address as it was when the row was locked (the "before" address)
  PERFORM public._aac_record_check(v_id, p_employee_id, v_emp.street, v_emp.barangay, v_emp.city, v_case, v_at, v_uid);

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[], text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_accessibility_report(uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[], text, text, text) TO authenticated, service_role;
