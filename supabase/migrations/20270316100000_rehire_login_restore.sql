-- 20270316100000_rehire_login_restore.sql
--
-- A rehired guard gets the login back.
--
-- WHY. revoke_account_on_employee_offboard (20260603160001) turns every linked login 'inactive' when an employee leaves, and nothing turned it on again at
-- rehire (most rehires arrive through the roster import), so returning guards could not sign in. Its "FORWARD-ONLY: reinstatement does NOT
-- auto-reactivate" choice is SUPERSEDED by the owner on 2026-12-29 ("automatic, with limits"): a plain guard login turns back on by itself; a
-- supervisor / other-role login and a person who was EVER marked 'deceased' need an admin's click; an unconfirmed login stays off.
--
-- WHAT.
--   1. public._restore_rehired_logins(employee, source): the one rule for the automatic path. Not callable through the API.
--   2. trg_restore_account_on_rehire on public.employees: runs it when a dismissed / backout / resigned / awol_permanent employee gets a non-terminal
--      status. ANY non-terminal status counts: a return happens in steps (resigned -> for_interview -> on_duty).
--   3. public.turn_login_back_on(...): the admin's button (service role only; the app computes the roles). It refuses a login that a departed
--      record also holds.
--   4. A one-time run of 1 for the people who already came back. A no-op on an empty database.
--
-- ROLLBACK. DROP TRIGGER trg_restore_account_on_rehire ON public.employees, then the three functions. Logins already turned on stay on (their audit
-- rows are the list: action 'user.login.restored').

SET LOCAL lock_timeout = '5s';

-- admin-tier-ok: turn_login_back_on — the 'admin' literal is the audit row's actor_role label; the tier check is has_admin_tier_role

-- active-gate-ok: _restore_rehired_logins — it takes no caller: run only by the employees trigger and this file (EXECUTE revoked from every API role)
CREATE OR REPLACE FUNCTION public._restore_rehired_logins(p_employee_id uuid, p_source text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_terminal CONSTANT text[] := ARRAY['dismissed','backout','resigned','awol_permanent','deceased'];
  v_emp      record;
  v_login    uuid;
  v_code     text;
  v_n        integer := 0;
BEGIN
  -- FOR SHARE: the one-time run holds no row lock of its own, and an offboarding must not slip in between this read and the activation.
  SELECT status, employee_type, user_id, linked_user_ids INTO v_emp FROM public.employees WHERE id = p_employee_id FOR SHARE;
  IF NOT FOUND OR v_emp.status IS NULL OR v_emp.status = ANY(c_terminal) OR v_emp.employee_type IS DISTINCT FROM 'guard' THEN
    RETURN 0;
  END IF;
  -- EVER deceased, not only just before this return (deceased -> resigned -> on_duty): an admin's click.
  IF EXISTS (SELECT 1 FROM public.employees_status_audit a
              WHERE a.employee_id = p_employee_id AND 'deceased' IN (a.old_status, a.new_status)) THEN
    RETURN 0;
  END IF;

  FOR v_login IN
    SELECT DISTINCT x FROM unnest(array_append(COALESCE(v_emp.linked_user_ids, ARRAY[]::uuid[]), v_emp.user_id)) AS x
     WHERE x IS NOT NULL ORDER BY x
  LOOP
    -- One sub-block per login: the roster import writes many employees in one transaction, so a login that cannot be turned on must never
    -- abort the employee write around it.
    BEGIN
      UPDATE public.profiles p SET status = 'active'
       WHERE p.id = v_login
         AND p.status = 'inactive'
         AND p.roles = ARRAY['guard']::text[]
         -- a login that a departed record also holds stays off (legacy duplicate holders)
         AND NOT EXISTS (SELECT 1 FROM public.employees o
                          WHERE o.id <> p_employee_id AND o.status = ANY(c_terminal)
                            AND (o.user_id = v_login OR o.linked_user_ids @> ARRAY[v_login]));
      IF FOUND THEN
        INSERT INTO public.audit_log (actor_role, action, resource_type, resource_id, metadata)
        VALUES ('system', 'user.login.restored', 'profile', v_login::text,
                jsonb_build_object('employee_id', p_employee_id, 'source', p_source));
        v_n := v_n + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- EWA01 (unconfirmed login) and EWA02 (cannot verify) from trg_profiles_activation_self_signup land here too: the login stays off.
      v_code := SQLSTATE;
      BEGIN
        INSERT INTO public.audit_log (actor_role, action, resource_type, resource_id, metadata)
        VALUES ('system', 'user.login.restore_skipped', 'profile', v_login::text,
                jsonb_build_object('employee_id', p_employee_id, 'source', p_source, 'sqlstate', v_code));
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'rehire login restore: the skip could not be recorded (%)', SQLSTATE;
      END;
    END;
  END LOOP;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public._restore_rehired_logins(uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.restore_account_on_employee_rehire()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM public._restore_rehired_logins(NEW.id, 'rehire');
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.restore_account_on_employee_rehire() FROM PUBLIC, anon, authenticated;

-- 'deceased' is left out of the OLD list on purpose: bringing that login back takes an admin. The helper also refuses an earlier 'deceased'.
CREATE OR REPLACE TRIGGER trg_restore_account_on_rehire
  AFTER UPDATE OF status ON public.employees
  FOR EACH ROW
  WHEN (
    old.status IN ('dismissed', 'backout', 'resigned', 'awol_permanent')
    AND new.status IS NOT NULL
    AND new.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
  )
  EXECUTE FUNCTION public.restore_account_on_employee_rehire();

-- The admin's button. Gates and lock order follow link_account_to_employee: K shared -> the actor's and the login's profiles (id order) -> the
-- employee row, locked in id order with every other record that holds the login. p_expect is what the admin's screen showed: {employee_status, employee_type, profile_roles}.
-- active-gate-ok: turn_login_back_on — an explicit-actor function reachable only by the service role; it requires the actor's profile to be active and admin tier under the profiles lock
CREATE OR REPLACE FUNCTION public.turn_login_back_on(
  p_actor_id    uuid,
  p_account_id  uuid,
  p_employee_id uuid,
  p_new_roles   text[],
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
  v_c_status   text;
  v_c_roles    text[];
  v_t          record;
  v_have_actor boolean := false;
  v_have_acct  boolean := false;
  v_changed    text;
BEGIN
  IF p_actor_id IS NULL OR p_account_id IS NULL OR p_employee_id IS NULL OR p_new_roles IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'turn_on_args_invalid';
  END IF;
  -- the CASE keeps jsonb_array_elements off a non-array (parenthesised: plpgsql ends an IF at the first bare THEN)
  IF p_expect IS NULL
     OR jsonb_typeof(p_expect -> 'employee_status') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_expect -> 'employee_type') IS DISTINCT FROM 'string'
     OR (CASE WHEN jsonb_typeof(p_expect -> 'profile_roles') IS DISTINCT FROM 'array' THEN true
              ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(p_expect -> 'profile_roles') x WHERE jsonb_typeof(x) <> 'string') END) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'turn_on_expect_invalid';
  END IF;
  IF p_account_id = c_system THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL);
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'turn_on_isolation';
  END IF;

  -- K: a pending Human Resources restriction is waited for, and a later one waits for this commit (20270206100000).
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('website_leads_edit_right', 0));

  FOR v_pr IN
    SELECT id, status, roles, admin_classifications, email FROM public.profiles
     WHERE id IN (p_actor_id, p_account_id) ORDER BY id FOR NO KEY UPDATE
  LOOP
    IF v_pr.id = p_actor_id THEN v_a_status := v_pr.status; v_a_roles := v_pr.roles; v_a_cls := v_pr.admin_classifications; v_a_email := v_pr.email; v_have_actor := true; END IF;
    IF v_pr.id = p_account_id THEN v_c_status := v_pr.status; v_c_roles := v_pr.roles; v_have_acct := true; END IF;
  END LOOP;

  IF NOT v_have_actor OR v_a_status IS DISTINCT FROM 'active' OR NOT COALESCE(public.has_admin_tier_role(v_a_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', NULL);
  END IF;
  IF NOT (v_a_roles && ARRAY['super_admin', 'department_manager']::text[]
          OR public.resignation_section_edit_ok(v_a_cls, 'human-resources')) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', 'human_resources');
  END IF;
  IF NOT v_have_acct THEN
    RETURN jsonb_build_object('status', 'not_found', 'detail', 'profile');
  END IF;
  IF NOT (v_a_roles @> ARRAY['super_admin']::text[]) AND COALESCE(public.has_admin_tier_role(v_c_roles), false) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', 'admin_account');
  END IF;
  -- audit triggers record the admin, not NULL (transaction-local)
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_actor_id, 'role', 'service_role')::text, true);

  -- the employee and every holder of the login, by id (as link_account_to_employee locks them)
  PERFORM 1 FROM public.employees
   WHERE id = p_employee_id OR user_id = p_account_id OR linked_user_ids @> ARRAY[p_account_id]
   ORDER BY id FOR UPDATE;
  SELECT status, employee_type, user_id, linked_user_ids INTO v_t FROM public.employees WHERE id = p_employee_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found', 'detail', 'employee');
  END IF;
  IF v_t.status IS NULL OR v_t.status = ANY(c_terminal) THEN
    RETURN jsonb_build_object('status', 'employee_inactive', 'detail', NULL);
  END IF;
  IF v_t.user_id IS DISTINCT FROM p_account_id AND NOT COALESCE(v_t.linked_user_ids @> ARRAY[p_account_id], false) THEN
    RETURN jsonb_build_object('status', 'not_linked', 'detail', NULL);
  END IF;
  IF v_c_status IS DISTINCT FROM 'inactive' THEN
    RETURN jsonb_build_object('status', 'not_off', 'detail', NULL);
  END IF;

  v_changed := CASE
    WHEN v_t.status IS DISTINCT FROM (p_expect ->> 'employee_status') THEN 'employee_status'
    WHEN v_t.employee_type IS DISTINCT FROM (p_expect ->> 'employee_type') THEN 'employee_type'
    WHEN ARRAY(SELECT x FROM unnest(COALESCE(v_c_roles, ARRAY[]::text[])) x ORDER BY 1)
         IS DISTINCT FROM ARRAY(SELECT x FROM jsonb_array_elements_text(p_expect -> 'profile_roles') x ORDER BY 1) THEN 'profile_roles'
    ELSE NULL
  END;
  IF v_changed IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'changed', 'detail', v_changed);
  END IF;

  -- Turning a login on never GRANTS admin access: every admin-tier role asked for must already be on the login.
  IF EXISTS (SELECT 1 FROM unnest(p_new_roles) r
              WHERE public.has_admin_tier_role(ARRAY[r]) AND NOT (r = ANY(COALESCE(v_c_roles, ARRAY[]::text[])))) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'detail', 'roles');
  END IF;

  -- as on the automatic path: a login that a departed record also holds stays off
  IF EXISTS (SELECT 1 FROM public.employees o
              WHERE o.id <> p_employee_id AND o.status = ANY(c_terminal)
                AND (o.user_id = p_account_id OR o.linked_user_ids @> ARRAY[p_account_id])) THEN
    RETURN jsonb_build_object('status', 'refused', 'detail', 'departed_holder');
  END IF;

  BEGIN
    UPDATE public.profiles SET status = 'active', roles = p_new_roles WHERE id = p_account_id;
  EXCEPTION
    WHEN SQLSTATE 'EWA01' THEN RETURN jsonb_build_object('status', 'refused', 'detail', 'self_signup');
    WHEN SQLSTATE 'EWA02' THEN RETURN jsonb_build_object('status', 'refused', 'detail', 'unverified');
  END;

  INSERT INTO public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, metadata)
  VALUES (p_actor_id, v_a_email,
          CASE WHEN v_a_roles @> ARRAY['super_admin']::text[] THEN 'super_admin'
               WHEN v_a_roles @> ARRAY['department_manager']::text[] THEN 'department_manager'
               ELSE 'admin' END,
          'user.login.turned_on', 'profile', p_account_id::text,
          jsonb_build_object('employee_id', p_employee_id, 'granted_roles', to_jsonb(p_new_roles)));

  RETURN jsonb_build_object('status', 'ok', 'detail', NULL);
END
$$;

REVOKE ALL ON FUNCTION public.turn_login_back_on(uuid, uuid, uuid, text[], jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.turn_login_back_on(uuid, uuid, uuid, text[], jsonb) TO service_role;

-- One time: people who came back before the trigger existed. "Came back" = a recorded terminal -> non-terminal status change (no such row:
-- left alone). The helper applies every limit, the ever-'deceased' one included. Nothing matches on an empty database.
DO $repair$
DECLARE
  c_terminal CONSTANT text[] := ARRAY['dismissed','backout','resigned','awol_permanent','deceased'];
  v_id uuid;
BEGIN
  FOR v_id IN
    SELECT e.id FROM public.employees e
     WHERE e.status <> ALL(c_terminal)
       AND EXISTS (SELECT 1 FROM public.employees_status_audit a
                    WHERE a.employee_id = e.id AND a.old_status = ANY(c_terminal) AND a.new_status <> ALL(c_terminal))
       AND EXISTS (SELECT 1 FROM public.profiles p
                    WHERE p.status = 'inactive' AND (p.id = e.user_id OR p.id = ANY(e.linked_user_ids)))
     ORDER BY e.id
  LOOP
    PERFORM public._restore_rehired_logins(v_id, 'rehire_repair');
  END LOOP;
END
$repair$;
