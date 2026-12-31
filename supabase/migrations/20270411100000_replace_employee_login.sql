-- 20270411100000_replace_employee_login.sql
--
-- Replace the old login while linking (#603), database part.
--
-- WHY. An employee who gets a new sign-in account keeps the old one on: two working logins for one person. The admin needs to turn the old one
-- off while linking the new one, undo it with the existing "Turn the login back on", and the rehire rule (20270316100000) must not turn a
-- replaced login on again.
--
-- WHAT.
--   1. public.employee_replaced_logins: one row per replacement; OPEN (closed_at null) = the old login is off because it was replaced.
--   2. public.replace_employee_login(actor, old, new, employee, expect) (service role only). The app calls it after a fresh link.
--      expect = {employee_type, links_version (previewed; the row must be that + 1), old_roles, new_roles}. Answers {status, detail}:
--        ok · forbidden (human_resources) · not_found (profile, employee) · employee_inactive · not_linked (old, new) · not_on (old, new)
--        changed (employee_type, links_version, old_roles, new_roles)
--        refused (same_login, admin_account, own_login, roles, other_holder, other_logins, self_signup, unverified)
--      Every answer but ok writes nothing.
--      One link can be used for one replacement: a second call on the same links_version answers changed, also after an undo.
--   3. Triggers close a marker when the old login becomes active by any route, or the old or the replacing login leaves the employee.
--   4. public._restore_rehired_logins skips a login with an open marker (edited in place on the live body).
-- Safe to apply before any app code: nothing calls the function yet and no marker exists.
--
-- ROLLBACK. Hide the offer (or REVOKE EXECUTE on replace_employee_login FROM service_role). Keep the table, the triggers and the rehire rule for
-- the replacements already made.

SET LOCAL lock_timeout = '5s';

-- table-grant-ok: employee_replaced_logins — no session role holds any privilege (no policy either); the SECURITY DEFINER functions here write it and service_role only reads it.
CREATE TABLE IF NOT EXISTS public.employee_replaced_logins (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id            uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  account_id             uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  replaced_by_account_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  replaced_at            timestamptz NOT NULL DEFAULT now(),
  replaced_by            uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  links_version          bigint NOT NULL,   -- the employee's version this replacement used
  closed_at              timestamptz
);

COMMENT ON TABLE public.employee_replaced_logins IS
  'A login turned off because another replaced it. closed_at null = still replaced: rehire leaves it off. Written by replace_employee_login and the marker triggers only.';

CREATE UNIQUE INDEX IF NOT EXISTS employee_replaced_logins_open_uniq
  ON public.employee_replaced_logins (employee_id, account_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS employee_replaced_logins_employee_idx ON public.employee_replaced_logins (employee_id);
CREATE INDEX IF NOT EXISTS employee_replaced_logins_account_idx ON public.employee_replaced_logins (account_id);
CREATE INDEX IF NOT EXISTS employee_replaced_logins_replacer_idx ON public.employee_replaced_logins (replaced_by_account_id);
CREATE INDEX IF NOT EXISTS employee_replaced_logins_actor_idx ON public.employee_replaced_logins (replaced_by);

ALTER TABLE public.employee_replaced_logins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.employee_replaced_logins FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.employee_replaced_logins TO service_role;

-- admin-tier-ok: replace_employee_login — the 'admin' literal is the audit row's actor_role label; the tier check is has_admin_tier_role

-- Gates and lock order follow turn_login_back_on: K shared -> the profiles of the actor, both logins and every login on the record (one
-- statement, id order) -> the employee row, locked in id order with every record that holds either login -> the old login's Auth row (FOR UPDATE)
-- -> its identities (FOR SHARE). FOR UPDATE, not the FOR SHARE of guard_profile_activation_self_signup: a new identity takes only FOR KEY SHARE on
-- the Auth row (foreign key), which FOR SHARE lets through. Offboarding, rehire and the accessibility trigger lock employee before profiles: a
-- 40P01 rolls the whole call back.
-- active-gate-ok: replace_employee_login — an explicit-actor function reachable only by the service role; it requires the actor's profile to be active and admin tier under the profiles lock
CREATE OR REPLACE FUNCTION public.replace_employee_login(
  p_actor_id    uuid,
  p_old         uuid,
  p_new         uuid,
  p_employee_id uuid,
  p_expect      jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_system     CONSTANT uuid   := '00000000-0000-0000-0000-0000000005a5';   -- SYSTEM_ACTOR_ID (replay-ok: a fixed, seeded reserved id)
  c_terminal   CONSTANT text[] := ARRAY['dismissed','backout','resigned','awol_permanent','deceased'];
  v_pr         record;
  v_a_status   text;
  v_a_roles    text[];
  v_a_cls      text[];
  v_a_email    text;
  v_o_status   text;
  v_o_roles    text[];
  v_n_status   text;
  v_n_roles    text[];
  v_t          record;
  v_have_actor boolean := false;
  v_have_old   boolean := false;
  v_have_new   boolean := false;
  v_changed    text;
  v_marker     boolean;
  v_on         integer;
  v_swap       boolean;
  v_logins     uuid[];
BEGIN
  IF p_actor_id IS NULL OR p_old IS NULL OR p_new IS NULL OR p_employee_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'replace_login_args_invalid';
  END IF;
  -- the CASE keeps jsonb_array_elements off a non-array (parenthesised: plpgsql ends an IF at the first bare THEN)
  IF p_expect IS NULL
     OR jsonb_typeof(p_expect -> 'employee_type') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_expect -> 'links_version') IS DISTINCT FROM 'number'
     OR (p_expect ->> 'links_version') !~ '^[0-9]{1,18}$'
     OR (CASE WHEN jsonb_typeof(p_expect -> 'old_roles') IS DISTINCT FROM 'array' THEN true
              ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(p_expect -> 'old_roles') x WHERE jsonb_typeof(x) <> 'string') END)
     OR (CASE WHEN jsonb_typeof(p_expect -> 'new_roles') IS DISTINCT FROM 'array' THEN true
              ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(p_expect -> 'new_roles') x WHERE jsonb_typeof(x) <> 'string') END) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'replace_login_expect_invalid';
  END IF;
  IF p_old = c_system OR p_new = c_system THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL);
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'replace_login_isolation';
  END IF;

  -- K: a pending Human Resources restriction is waited for, and a later one waits for this commit (20270206100000).
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('website_leads_edit_right', 0));

  -- read without a lock, to know which profiles to lock; checked again under the employee lock
  SELECT array_append(linked_user_ids, user_id) INTO v_logins FROM public.employees WHERE id = p_employee_id;

  FOR v_pr IN
    SELECT id, status, roles, admin_classifications, email FROM public.profiles
     WHERE id IN (p_actor_id, p_old, p_new) OR id = ANY(v_logins) ORDER BY id FOR NO KEY UPDATE
  LOOP
    IF v_pr.id = p_actor_id THEN v_a_status := v_pr.status; v_a_roles := v_pr.roles; v_a_cls := v_pr.admin_classifications; v_a_email := v_pr.email; v_have_actor := true; END IF;
    IF v_pr.id = p_old THEN v_o_status := v_pr.status; v_o_roles := v_pr.roles; v_have_old := true; END IF;
    IF v_pr.id = p_new THEN v_n_status := v_pr.status; v_n_roles := v_pr.roles; v_have_new := true; END IF;
  END LOOP;

  IF NOT v_have_actor OR v_a_status IS DISTINCT FROM 'active' OR NOT COALESCE(public.has_admin_tier_role(v_a_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL);
  END IF;
  IF NOT (v_a_roles && ARRAY['super_admin', 'department_manager']::text[]
          OR public.resignation_section_edit_ok(v_a_cls, 'human-resources')) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', 'human_resources');
  END IF;
  IF p_old = p_new THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'same_login');
  END IF;
  IF NOT v_have_old OR NOT v_have_new THEN
    RETURN jsonb_build_object('status', 'not_found', 'detail', 'profile');
  END IF;
  -- before the admin-tier line: the actor is always admin tier, so this is the answer that says why
  IF p_old = p_actor_id THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'own_login');
  END IF;
  -- whoever the actor is: an admin's login is never replaced here
  IF COALESCE(public.has_admin_tier_role(v_o_roles), false) THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'admin_account');
  END IF;

  PERFORM 1 FROM public.employees
   WHERE id = p_employee_id OR user_id IN (p_old, p_new) OR linked_user_ids && ARRAY[p_old, p_new]
   ORDER BY id FOR UPDATE;
  SELECT status, employee_type, user_id, linked_user_ids, links_version INTO v_t FROM public.employees WHERE id = p_employee_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found', 'detail', 'employee');
  END IF;
  IF v_t.status IS NULL OR v_t.status = ANY(c_terminal) THEN
    RETURN jsonb_build_object('status', 'employee_inactive', 'detail', NULL);
  END IF;
  -- previewed version + 1 = the fresh link and nothing else touched the employee's logins or addresses
  v_changed := CASE
    WHEN v_t.employee_type IS DISTINCT FROM (p_expect ->> 'employee_type') THEN 'employee_type'
    WHEN v_t.links_version IS DISTINCT FROM (p_expect ->> 'links_version')::bigint + 1
      -- this link was used already (an undo of an additional-slot replacement leaves the version where it was)
      OR EXISTS (SELECT 1 FROM public.employee_replaced_logins m
                  WHERE m.employee_id = p_employee_id AND m.links_version = v_t.links_version)
      -- a login joined the record after the profiles were locked
      OR EXISTS (SELECT 1 FROM unnest(array_append(v_t.linked_user_ids, v_t.user_id)) AS x
                  WHERE x IS NOT NULL AND x NOT IN (p_actor_id, p_old, p_new) AND NOT COALESCE(x = ANY(v_logins), false)) THEN 'links_version'
    ELSE NULL
  END;
  IF v_changed IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'changed', 'detail', v_changed);
  END IF;
  IF v_t.user_id IS DISTINCT FROM p_new AND NOT COALESCE(v_t.linked_user_ids @> ARRAY[p_new], false) THEN
    RETURN jsonb_build_object('status', 'not_linked', 'detail', 'new');
  END IF;
  IF v_t.user_id IS DISTINCT FROM p_old AND NOT COALESCE(v_t.linked_user_ids @> ARRAY[p_old], false) THEN
    RETURN jsonb_build_object('status', 'not_linked', 'detail', 'old');
  END IF;
  IF v_o_status IS DISTINCT FROM 'active' THEN
    RETURN jsonb_build_object('status', 'not_on', 'detail', 'old');
  END IF;
  IF v_n_status IS DISTINCT FROM 'active' THEN
    RETURN jsonb_build_object('status', 'not_on', 'detail', 'new');
  END IF;

  -- role SETS: what the admin saw, and equal to each other (undo gives the same roles back, the person loses no screen)
  v_changed := CASE
    WHEN ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(v_o_roles, ARRAY[]::text[])) x ORDER BY 1)
         IS DISTINCT FROM ARRAY(SELECT DISTINCT x FROM jsonb_array_elements_text(p_expect -> 'old_roles') x ORDER BY 1) THEN 'old_roles'
    WHEN ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(v_n_roles, ARRAY[]::text[])) x ORDER BY 1)
         IS DISTINCT FROM ARRAY(SELECT DISTINCT x FROM jsonb_array_elements_text(p_expect -> 'new_roles') x ORDER BY 1) THEN 'new_roles'
    ELSE NULL
  END;
  IF v_changed IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'changed', 'detail', v_changed);
  END IF;
  IF NOT (COALESCE(v_o_roles, ARRAY[]::text[]) <@ COALESCE(v_n_roles, ARRAY[]::text[])
          AND COALESCE(v_n_roles, ARRAY[]::text[]) <@ COALESCE(v_o_roles, ARRAY[]::text[])) THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'roles');
  END IF;

  IF EXISTS (SELECT 1 FROM public.employees o
              WHERE o.id <> p_employee_id AND (o.user_id = p_old OR o.linked_user_ids @> ARRAY[p_old])) THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'other_holder');
  END IF;
  -- exactly ONE other login that is on, over both slots (an old alias array may hold NULLs; the join drops them)
  SELECT count(*) INTO v_on FROM public.profiles p
   WHERE p.status = 'active' AND p.id <> p_new
     AND p.id IN (SELECT x FROM unnest(array_append(v_t.linked_user_ids, v_t.user_id)) AS x WHERE x IS NOT NULL);
  IF v_on <> 1 THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'other_logins');
  END IF;

  -- Could it be turned back on today? As guard_profile_activation_self_signup decides it: no Auth row = yes; else only a marker that is FALSE.
  -- Locks first: an Auth or identity write still in flight is waited for, then judged. FOR UPDATE, not FOR SHARE: a new identity takes only
  -- FOR KEY SHARE on the Auth row (foreign key), which FOR SHARE lets through. The identity rows carry the lock for an UPDATE or DELETE of one.
  PERFORM 1 FROM auth.users u WHERE u.id = p_old FOR UPDATE;
  IF FOUND THEN
    PERFORM 1 FROM auth.identities i WHERE i.user_id = p_old ORDER BY i.id FOR SHARE;
    v_marker := public.auth_login_is_self_signup_by_id(p_old);
    IF v_marker IS NULL THEN
      RETURN jsonb_build_object('status', 'refused', 'detail', 'unverified');
    ELSIF v_marker THEN
      RETURN jsonb_build_object('status', 'refused', 'detail', 'self_signup');
    END IF;
  END IF;

  -- audit triggers record the admin, not NULL (transaction-local)
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_actor_id, 'role', 'service_role')::text, true);

  UPDATE public.profiles SET status = 'inactive' WHERE id = p_old;

  -- The main slot moves in ONE update, so both logins are on the row at every moment (Guard Request notices read the main slot only).
  v_swap := v_t.user_id IS NOT DISTINCT FROM p_old;
  IF v_swap THEN
    UPDATE public.employees
       SET user_id = p_new,
           linked_user_ids = array_append(array_remove(array_remove(linked_user_ids, p_new), p_old), p_old)
     WHERE id = p_employee_id;
  END IF;

  -- A was replaced by p_old, which is now replaced itself: A's marker follows to p_new, else unlinking or deleting p_old would close it and a
  -- rehire would turn A on again.
  UPDATE public.employee_replaced_logins SET replaced_by_account_id = p_new
   WHERE employee_id = p_employee_id AND replaced_by_account_id = p_old AND closed_at IS NULL;

  INSERT INTO public.employee_replaced_logins (employee_id, account_id, replaced_by_account_id, replaced_by, links_version)
  VALUES (p_employee_id, p_old, p_new, p_actor_id, v_t.links_version);

  INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  VALUES (p_actor_id, v_a_email,
          CASE WHEN v_a_roles @> ARRAY['super_admin']::text[] THEN 'super_admin'
               WHEN v_a_roles @> ARRAY['department_manager']::text[] THEN 'department_manager'
               ELSE 'admin' END,
          'user.login.replaced', 'profile', p_old::text,
          jsonb_build_object('employee_id', p_employee_id, 'replaced_by_account_id', p_new, 'main_slot_swapped', v_swap));

  RETURN jsonb_build_object('status', 'ok', 'detail', NULL);
END
$$;

REVOKE ALL ON FUNCTION public.replace_employee_login(uuid, uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_employee_login(uuid, uuid, uuid, uuid, jsonb) TO service_role;

-- Marker closing. SECURITY DEFINER: the HR form writes the link columns as `authenticated`, which has no rights on the table.
CREATE OR REPLACE FUNCTION public.close_replaced_login_on_activation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.employee_replaced_logins SET closed_at = now() WHERE account_id = NEW.id AND closed_at IS NULL;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.close_replaced_login_on_activation() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trg_profiles_close_replaced_login
  AFTER UPDATE OF status ON public.profiles
  FOR EACH ROW
  WHEN (new.status = 'active' AND old.status IS DISTINCT FROM 'active')
  EXECUTE FUNCTION public.close_replaced_login_on_activation();

-- "Left" = in neither user_id nor linked_user_ids of the new row (NULL-safe: old arrays hold NULLs).
CREATE OR REPLACE FUNCTION public.close_replaced_login_on_unlink()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.employee_replaced_logins m SET closed_at = now()
   WHERE m.employee_id = NEW.id AND m.closed_at IS NULL
     AND NOT (COALESCE(m.account_id = NEW.user_id OR NEW.linked_user_ids @> ARRAY[m.account_id], false)
              AND COALESCE(m.replaced_by_account_id = NEW.user_id OR NEW.linked_user_ids @> ARRAY[m.replaced_by_account_id], false));
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.close_replaced_login_on_unlink() FROM PUBLIC, anon, authenticated;

-- The name sorts before trg_restore_account_on_rehire: one save that unlinks the replacing login AND rehires must close the marker first.
CREATE OR REPLACE TRIGGER trg_close_replaced_login_on_unlink
  AFTER UPDATE OF user_id, linked_user_ids ON public.employees
  FOR EACH ROW
  WHEN (old.user_id IS DISTINCT FROM new.user_id OR old.linked_user_ids IS DISTINCT FROM new.linked_user_ids)
  EXECUTE FUNCTION public.close_replaced_login_on_unlink();

-- The rehire rule leaves a replaced login off. Edited in place on the live body.
DO $rebuild$
DECLARE
  v_src    text;
  v_out    text;
  v_anchor text := $anchor$         AND p.roles = ARRAY['guard']::text[]
$anchor$;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public._restore_rehired_logins(uuid, text)');
  IF v_src IS NULL THEN
    RAISE EXCEPTION '_restore_rehired_logins does not exist: this migration edits it, it does not create it';
  END IF;

  IF position('employee_replaced_logins' IN v_src) > 0 THEN
    RAISE NOTICE '_restore_rehired_logins already skips replaced logins: skipping';
    RETURN;
  END IF;

  IF position(v_anchor IN v_src) = 0 THEN
    RAISE EXCEPTION '_restore_rehired_logins: the roles anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it';
  END IF;

  v_out := replace(v_src, v_anchor, v_anchor || $edit$         -- 20270411100000: a login an admin replaced stays off while its marker is open
         AND NOT EXISTS (SELECT 1 FROM public.employee_replaced_logins m
                          WHERE m.employee_id = p_employee_id AND m.account_id = v_login AND m.closed_at IS NULL)
$edit$);

  IF length(v_out) - length(v_src) <> 276 THEN
    RAISE EXCEPTION '_restore_rehired_logins: the edit changed % bytes, expected 276', length(v_out) - length(v_src);
  END IF;

  -- CREATE OR REPLACE ... SET replaces the whole proconfig: every SET of the live function is restated (only search_path).
  EXECUTE $head$CREATE OR REPLACE FUNCTION public._restore_rehired_logins(p_employee_id uuid, p_source text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp$head$ || ' AS ' || quote_literal(v_out);
END
$rebuild$;

REVOKE ALL ON FUNCTION public._restore_rehired_logins(uuid, text) FROM PUBLIC, anon, authenticated;

-- Postconditions (shape only, accumulated into one report): every arm reads what this file just wrote, so an empty database satisfies them.
-- replay-ok: shape assertions over the objects this file wrote, no target rows
DO $verify$
DECLARE
  c_table  CONSTANT text := 'public.employee_replaced_logins';
  problems text[] := '{}';
  v_fn     text;
  v_role   text;
  v_priv   text;
  v_cfg    text[];
  v_def    boolean;
BEGIN
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = c_table::regclass) THEN
    problems := problems || format('%s has row level security off', c_table);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c_table::regclass) THEN
    problems := problems || format('%s has a policy', c_table);
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_table_privilege(v_role, c_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
      problems := problems || format('%s holds a privilege on %s', v_role, c_table);
    END IF;
  END LOOP;
  IF NOT has_table_privilege('service_role', c_table, 'SELECT') THEN
    problems := problems || format('service_role cannot read %s', c_table);
  END IF;
  FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF has_table_privilege('service_role', c_table, v_priv) THEN
      problems := problems || format('service_role holds %s on %s', v_priv, c_table);
    END IF;
  END LOOP;

  FOREACH v_fn IN ARRAY ARRAY['public.replace_employee_login(uuid, uuid, uuid, uuid, jsonb)', 'public.close_replaced_login_on_activation()',
                              'public.close_replaced_login_on_unlink()', 'public._restore_rehired_logins(uuid, text)'] LOOP
    SELECT p.proconfig, p.prosecdef INTO v_cfg, v_def FROM pg_proc p WHERE p.oid = v_fn::regprocedure;
    IF v_cfg IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[] THEN
      problems := problems || format('%s proconfig is %s, expected search_path=public, pg_temp', v_fn, v_cfg);
    END IF;
    IF NOT COALESCE(v_def, false) THEN
      problems := problems || format('%s is not SECURITY DEFINER', v_fn);
    END IF;
    IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      problems := problems || format('anon or authenticated can EXECUTE %s', v_fn);
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', 'public.replace_employee_login(uuid, uuid, uuid, uuid, jsonb)', 'EXECUTE') THEN
    problems := problems || format('service_role cannot EXECUTE replace_employee_login');
  END IF;

  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgenabled = 'O'
        AND ((t.tgname = 'trg_profiles_close_replaced_login' AND t.tgrelid = 'public.profiles'::regclass)
          OR (t.tgname = 'trg_close_replaced_login_on_unlink' AND t.tgrelid = 'public.employees'::regclass))) <> 2 THEN
    problems := problems || format('a marker-closing trigger is missing or off');
  END IF;
  IF position('employee_replaced_logins' IN (SELECT p.prosrc FROM pg_proc p WHERE p.oid = 'public._restore_rehired_logins(uuid, text)'::regprocedure)) = 0 THEN
    problems := problems || format('_restore_rehired_logins does not skip replaced logins');
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270411100000 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
