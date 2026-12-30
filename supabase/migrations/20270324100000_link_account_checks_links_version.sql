-- 20270324100000_link_account_checks_links_version.sql
--
-- The locked link step re-checks the employee's links_version the admin saw.
--
-- WHY. The app compared the version of the confirmation (employees.links_version: moves when the employee's logins or addresses change) before calling
-- public.link_account_to_employee, and the function never looked at it again. An e-mail or login edit landing between that read and the row lock left a
-- stale confirmation valid (an e-mail-only edit changes no other value the snapshot carries).
--
-- WHAT CHANGES. link_account_to_employee is edited IN PLACE on the live body (read prosrc, bail when the edit is present, RAISE when the anchor is gone,
-- assert the byte delta, restate every SET): one arm in the v_changed CASE, which runs under the employee row lock: when p_expect carries
-- links_version and the locked row's differs, the answer is status 'changed', detail 'links_version', nothing written. v_t is employees%ROWTYPE read
-- with SELECT *, so it already carries the column. Signature, SECURITY DEFINER, search_path and the service-role-only ACL are unchanged.
--
-- The key is OPTIONAL: app code that does not send it behaves as before, and app code that does send it works against the old function (which ignores
-- it), so this file and the app can go live in either order.
--
-- ROLLBACK. Re-run the edit in reverse on the live body (remove the links_version comment line and WHEN arm), or re-apply
-- 20270206100000_link_account_hr_edit_right_lock.sql then 20270217100000_link_replace_records_contact_confirmation.sql's function edit.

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

  IF position($probe$p_expect ? 'links_version'$probe$ IN v_src) > 0 THEN
    RAISE NOTICE 'link_account_to_employee already checks links_version: skipping';
    RETURN;
  END IF;

  IF position($anchor$    WHEN p_expect ? 'full_name' AND v_t.full_name IS DISTINCT FROM (p_expect ->> 'full_name') THEN 'full_name'
$anchor$ IN v_src) = 0 THEN
    RAISE EXCEPTION 'link_account_to_employee: the full_name arm anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it';
  END IF;

  v_out := replace(v_src,
    $anchor$    WHEN p_expect ? 'full_name' AND v_t.full_name IS DISTINCT FROM (p_expect ->> 'full_name') THEN 'full_name'
$anchor$,
    $edit$    WHEN p_expect ? 'full_name' AND v_t.full_name IS DISTINCT FROM (p_expect ->> 'full_name') THEN 'full_name'
    -- 20270324100000: the version the admin saw, re-checked under the employee lock (a login or address edit since then).
    WHEN p_expect ? 'links_version' AND v_t.links_version IS DISTINCT FROM (p_expect ->> 'links_version')::bigint THEN 'links_version'
$edit$);

  IF v_out = v_src THEN
    RAISE EXCEPTION 'link_account_to_employee: the replacement was a no-op';
  END IF;
  IF length(v_out) - length(v_src) <> 258 THEN
    RAISE EXCEPTION 'link_account_to_employee: the edit changed % bytes, expected 258', length(v_out) - length(v_src);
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
-- replay-ok: shape assertions over the function this file wrote, no target rows
DO $verify$
DECLARE
  problems text[] := '{}';
  v_src    text;
  v_cfg    text[];
  v_def    boolean;
BEGIN
  SELECT p.prosrc, p.proconfig, p.prosecdef INTO v_src, v_cfg, v_def FROM pg_proc p
   WHERE p.oid = 'public.link_account_to_employee(uuid, uuid, uuid, text, text[], jsonb, jsonb)'::regprocedure;
  IF position($probe$p_expect ? 'links_version'$probe$ IN v_src) = 0 THEN
    problems := problems || format('link_account_to_employee does not check links_version');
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
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270324100000 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
