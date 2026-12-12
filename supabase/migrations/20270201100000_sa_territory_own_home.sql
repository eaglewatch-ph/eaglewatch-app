-- SA territory map (#1796): the own home of an admin without the human-resources view, read in SQL.
--
-- sa_territory_homes(actor, client) tests the admin tier first, and that branch is assignment-driven: an admin who is also an SA
-- but supervises only another client's stores (or holds a permanent-out status) gets no row, and the rows it does return for an
-- admin are everyone's, so the loader had to cut them down to "own" in TypeScript with a looser identity rule than the one the
-- SA branch uses. This function is the own-home read for any 'own'-scope viewer, independent of client assignments and of the
-- admin tier, with the SA branch's fail-closed identity rule (20261111200000_sa_territory_read.sql):
--   * the actor's profile must be status 'active' and carry an admin-tier role or the 'sa' role, else nothing;
--   * exactly one employee row with user_id = actor, else (none) a lone linked_user_ids alias, else nothing: two or more primary
--     rows, or two or more alias matches, return nothing, never a guess;
--   * that employee's home, only when it has coordinates. Never another employee's.
-- A new function (the sa_territory_homes signature is untouched). SECURITY DEFINER, service_role only: employees.latitude /
-- longitude / geocode_precision are closed to `authenticated` by column grants. The caller passes the verified user id.
-- A revert is DROP FUNCTION public.sa_territory_own_home(uuid).

CREATE OR REPLACE FUNCTION public.sa_territory_own_home(p_actor uuid)
RETURNS TABLE (
  employee_id       uuid,
  latitude          double precision,
  longitude         double precision,
  geocode_precision text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_roles   text[];
  v_status  text;
  v_primary uuid[];
  v_linked  uuid[];
  v_emp     uuid;
BEGIN
  SELECT p.roles, p.status INTO v_roles, v_status FROM public.profiles p WHERE p.id = p_actor;
  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' THEN
    RETURN;
  END IF;
  -- IS NOT TRUE, not NOT (...): a NULL element in roles makes 'sa' = ANY (...) NULL, and IF NOT NULL would skip the RETURN.
  IF (public.has_admin_tier_role(v_roles) OR 'sa' = ANY (v_roles)) IS NOT TRUE THEN
    RETURN;
  END IF;

  SELECT array_agg(e.id) INTO v_primary FROM public.employees e WHERE e.user_id = p_actor;
  IF cardinality(v_primary) = 1 THEN
    v_emp := v_primary[1];
  ELSIF v_primary IS NULL THEN
    SELECT array_agg(e.id) INTO v_linked FROM public.employees e WHERE p_actor = ANY (e.linked_user_ids);
    IF cardinality(v_linked) = 1 THEN
      v_emp := v_linked[1];
    END IF;
  END IF;

  IF v_emp IS NOT NULL THEN
    RETURN QUERY
    SELECT e.id, e.latitude, e.longitude, e.geocode_precision
      FROM public.employees e
     WHERE e.id = v_emp AND e.latitude IS NOT NULL AND e.longitude IS NOT NULL;
  END IF;
  RETURN;
END
$fn$;

COMMENT ON FUNCTION public.sa_territory_own_home(uuid) IS
  'The verified actor''s own home coordinates (personal data), independent of client assignments: exactly one primary employee row, else a lone alias, else nothing. SECURITY DEFINER, service_role only.';

REVOKE ALL ON FUNCTION public.sa_territory_own_home(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_territory_own_home(uuid) TO service_role;

-- Postcondition (catalog only, replay-safe): problems accumulate, one raise.
DO $verify_sa_territory_own_home$
DECLARE
  problems text[] := ARRAY[]::text[];
  f regprocedure := 'public.sa_territory_own_home(uuid)'::regprocedure;
  v_cfg text[];
BEGIN
  SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = f;
  IF v_cfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%') THEN
    problems := problems || 'sa_territory_own_home has no pinned search_path'::text;
  END IF;
  IF has_function_privilege('anon', f, 'EXECUTE') THEN problems := problems || 'sa_territory_own_home executable by anon'::text; END IF;
  IF has_function_privilege('authenticated', f, 'EXECUTE') THEN problems := problems || 'sa_territory_own_home executable by authenticated'::text; END IF;
  IF NOT has_function_privilege('service_role', f, 'EXECUTE') THEN problems := problems || 'sa_territory_own_home not executable by service_role'::text; END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = f) THEN problems := problems || 'sa_territory_own_home is not SECURITY DEFINER'::text; END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_territory_own_home postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_sa_territory_own_home$;
