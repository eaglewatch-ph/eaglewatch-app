-- 20270217100000_link_replace_records_contact_confirmation.sql
--
-- A contact number an admin typed over the old one while linking a sign-up is remembered as CONFIRMED, so the weekly roster import stops putting the old site's number back.
--
-- WHY. link_account_to_employee (the "Update contact number" tick on /dashboard/admin/users, 20270201123000 / 20270206100000) writes employees.contact_number. The next roster
-- import (_reseed_employees_run) treats the old site's sheet as master and keeps the app's number only when the GUARD confirmed it through an accessibility_reports row filed after
-- the old site's value was first seen. An admin's link-time number never has such a row, so the import silently overwrote it. The next migration
-- (20270217100100_reseed_link_confirmation_protects_contact.sql) makes the import read this table as a second kind of confirmation for the CONTACT number (civil status stays
-- accessibility-only).
--
-- WHAT CHANGES.
--   1. public.employee_contact_confirmations: one row per confirmation (employee, the number stored, when, by whom, source). Service-role-only (no session grant: raw phone numbers).
--      source is a CHECK list today holding 'account_link'; a later kind of confirmation extends the list.
--   2. public.link_account_to_employee is edited IN PLACE on the live body (the hot-function shape: read prosrc, bail when the edit is present, RAISE when the anchor is gone, assert
--      the byte delta, restate every SET): when, and only when, the call stored p_patch.replace_contact_number (v_replace_phone, the same value the employees UPDATE writes), the same
--      transaction inserts one confirmation row, right after the employees UPDATE and before the profile UPDATE. A link without a replace, and every refused or rolled-back link,
--      writes no row. Signature, SECURITY DEFINER, search_path and the service-role-only ACL are unchanged.
--
-- ROLLBACK. Re-apply the previous body (20270206100000_link_account_hr_edit_right_lock.sql), then DROP TABLE public.employee_contact_confirmations (only after the import migration is
-- rolled back too: it reads the table).

CREATE TABLE IF NOT EXISTS public.employee_contact_confirmations (
  id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id    uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  contact_number text        NOT NULL,
  confirmed_at   timestamptz NOT NULL DEFAULT now(),
  confirmed_by   uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  source         text        NOT NULL CHECK (source IN ('account_link'))
);
CREATE INDEX IF NOT EXISTS employee_contact_confirmations_employee_idx ON public.employee_contact_confirmations (employee_id, confirmed_at DESC);

COMMENT ON TABLE public.employee_contact_confirmations IS
  'Contact numbers a person with the right to edit them put on an employee (today: the "Update contact number" tick of an account link), kept so the roster import treats the number as confirmed (like a guard''s Accessibility form). Written by link_account_to_employee in the link''s own transaction; read by _reseed_employees_run and the contact-differs list. Raw phone numbers: service role only.';

ALTER TABLE public.employee_contact_confirmations ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: employee_contact_confirmations — written only by the SECURITY DEFINER link_account_to_employee, read by the SECURITY DEFINER import and list functions and by service_role; no policy and no session grant on purpose (raw contact numbers)
REVOKE ALL ON public.employee_contact_confirmations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.employee_contact_confirmations TO service_role;

DO $rebuild$
DECLARE
  v_src text;
  v_out text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'link_account_to_employee' AND p.pronargs = 7;
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'link_account_to_employee does not exist: this migration edits it, it does not create it';
  END IF;

  IF position($probe$INSERT INTO public.employee_contact_confirmations$probe$ IN v_src) > 0 THEN
    RAISE NOTICE 'link_account_to_employee already records a contact confirmation: skipping';
    RETURN;
  END IF;

  IF position($anchor$  UPDATE public.profiles SET status = 'active', roles = p_new_roles WHERE id = p_account_id;
$anchor$ IN v_src) = 0 THEN
    RAISE EXCEPTION 'link_account_to_employee: the profiles UPDATE anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it';
  END IF;

  v_out := replace(v_src,
    $anchor$  UPDATE public.profiles SET status = 'active', roles = p_new_roles WHERE id = p_account_id;
$anchor$,
    $edit$  -- 20270217100000: the number just stored by a replace is a contact confirmation (the roster import keeps it; see _reseed_employees_run). Same transaction as the write above.
  IF v_replace_phone IS NOT NULL THEN
    INSERT INTO public.employee_contact_confirmations (employee_id, contact_number, confirmed_by, source)
    VALUES (p_employee_id, v_replace_phone, p_actor_id, 'account_link');
  END IF;

  UPDATE public.profiles SET status = 'active', roles = p_new_roles WHERE id = p_account_id;
$edit$);

  IF v_out = v_src THEN
    RAISE EXCEPTION 'link_account_to_employee: the replacement was a no-op';
  END IF;
  IF length(v_out) - length(v_src) <> 405 THEN
    RAISE EXCEPTION 'link_account_to_employee: the edit changed % bytes, expected 405', length(v_out) - length(v_src);
  END IF;

  -- CREATE OR REPLACE ... SET replaces the whole proconfig: every SET of the live function is restated (only search_path).
  EXECUTE $head$CREATE OR REPLACE FUNCTION public.link_account_to_employee(
  p_actor_id    uuid,
  p_account_id  uuid,
  p_employee_id uuid,
  p_slot        text,
  p_new_roles   text[],
  p_patch       jsonb,
  p_expect      jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp$head$ || ' AS ' || quote_literal(v_out);
END
$rebuild$;

REVOKE ALL ON FUNCTION public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb) TO service_role;

-- Postconditions (shape only, accumulated into one report): every arm reads what this file just wrote, so an empty database satisfies them from zero and on prod.
-- replay-ok: shape assertions over the function and table this file wrote, no target rows
DO $verify$
DECLARE
  problems text[] := '{}';
  v_src    text;
  v_cfg    text[];
  v_def    boolean;
BEGIN
  SELECT p.prosrc, p.proconfig, p.prosecdef INTO v_src, v_cfg, v_def FROM pg_proc p
   WHERE p.oid = 'public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb)'::regprocedure;
  IF position('INSERT INTO public.employee_contact_confirmations' IN v_src) = 0 THEN
    problems := problems || format('link_account_to_employee does not record a contact confirmation');
  END IF;
  IF position('IF v_replace_phone IS NOT NULL THEN' || E'\n    INSERT INTO public.employee_contact_confirmations' IN v_src) = 0 THEN
    problems := problems || format('the confirmation insert is not guarded by v_replace_phone');
  END IF;
  IF v_cfg IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[] THEN
    problems := problems || format('link_account_to_employee proconfig is %s, expected search_path=public, pg_temp', v_cfg);
  END IF;
  IF NOT COALESCE(v_def, false) THEN
    problems := problems || format('link_account_to_employee is not SECURITY DEFINER');
  END IF;
  IF NOT has_function_privilege('service_role', 'public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb)', 'EXECUTE') THEN
    problems := problems || format('service_role lost EXECUTE on link_account_to_employee');
  END IF;
  IF has_function_privilege('anon', 'public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb)', 'EXECUTE') THEN
    problems := problems || format('anon or authenticated can EXECUTE link_account_to_employee');
  END IF;
  IF has_table_privilege('anon', 'public.employee_contact_confirmations', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('authenticated', 'public.employee_contact_confirmations', 'SELECT,INSERT,UPDATE,DELETE') THEN
    problems := problems || format('a session role holds a privilege on employee_contact_confirmations');
  END IF;
  IF NOT has_table_privilege('service_role', 'public.employee_contact_confirmations', 'SELECT') THEN
    problems := problems || format('service_role cannot read employee_contact_confirmations');
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270217100000 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
