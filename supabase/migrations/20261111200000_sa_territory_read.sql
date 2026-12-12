-- SA territory map, PR A (read side): docs/superpowers/plans/2026-11-11-sa-territory-map.md.
--
-- Three functions behind the McDonald's "Territories" map. No tables, no writes: a revert is DROP FUNCTION x3.
--
--   sa_territory_eligible_stores(client)  INVOKER. The one definition of "an active store of this client" (plan decision 7):
--       detachments.client_id = client, status operational / single_post (DETACHMENT_ACTIVE_STATUSES) and no linked
--       mcdo_stores row with closed_at set. mcdo_stores.detachment_id is unique, so a store has at most one link; a store with
--       no link is still eligible (NULL store_code / store_region). The client is an argument, so no production id is baked
--       into SQL and the map extends to another client later. PR B/C reuse it for draft-row validation and apply.
--   sa_territory_current(client)          INVOKER. One row per (eligible store, relevant supervisor row). A supervisor row is
--       relevant when position = 'Security Assistant' (the canonical SA assignment: the mirror trigger, the Manpower page and
--       the store-group triggers all use the position) OR its holder is employee_type 'sa' (so a legacy mismatch, e.g. an
--       sa-type employee in a Detachment Commander position, is visible rather than hidden). A store with no relevant row is
--       exactly one row with NULL ds_id / employee columns. Other positions (DC, ADC, SIC) never appear. Ordered by
--       (detachment_id, ds_id) so the loader can page it with a stable order.
--   sa_territory_homes(actor, client)     SECURITY DEFINER, service_role only. Home coordinates (employees.latitude /
--       longitude / geocode_precision are personal data, closed to `authenticated` by column grants,
--       20260908130000_employees_column_grant_tier_c.sql), so the only way to read them is this function, called by the
--       server loader with the VERIFIED user id after the page gates. The privacy rule lives here, in SQL:
--         * the actor's profile must be status 'active', else nothing;
--         * an admin-tier actor (has_admin_tier_role) gets, for p_client_id, the homes of employees who hold a Security
--           Assistant position at one of that client's eligible stores, plus active employee_type 'sa' employees who hold no
--           supervisor row at any OTHER client's store (so a proposal can target a free SA). Never another client's SAs,
--           permanent-out employees (EMPLOYEE_INACTIVE_STATUSES) or non-SA staff;
--         * an SA actor (profiles.roles has 'sa') gets exactly their own employee's home;
--         * everyone else (guard, supervisor, ...) gets nothing.
--       Employees without coordinates are never returned. Homes are never logged and never put in a URL (app side).
--
-- "Which employee is this login" (SA branch) follows lib/employees/employee-for-user.ts: the primary user_id match wins, else a
-- lone linked_user_ids alias, else (two or more alias matches) nothing, never a guess. Deliberate, fail-closed differences from
-- the TS helper, because this decides who may see a home address:
--   1. the TS helper takes the FIRST of several primary rows (employees.user_id is unique only for employee_type 'office');
--      here more than one primary match returns nothing;
--   2. the profile must be active and carry the 'sa' role (the helper never looks at the profile);
--   3. employee_type is not filtered (the helper's caller passes its own types); the role is what makes the actor an SA.
--
-- Grants: homes is revoked from PUBLIC, anon and authenticated and granted to service_role only (a service-role grant alone
-- restricts nothing: PUBLIC holds EXECUTE on a new function). The two INVOKER read functions run under the caller's RLS
-- (detachments / mcdo_stores / detachment_supervisors / employees "authenticated read"); anon is revoked, authenticated and
-- service_role are granted.

CREATE OR REPLACE FUNCTION public.sa_territory_eligible_stores(p_client_id uuid)
RETURNS TABLE (
  detachment_id uuid,
  store_name    text,
  store_code    text,
  status        text,
  latitude      double precision,
  longitude     double precision,
  area          text,
  city          text,
  store_region  text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
  SELECT d.id, d.name, m.store_code, d.status, d.latitude, d.longitude, d.area, d.city, m.region
    FROM public.detachments d
    LEFT JOIN public.mcdo_stores m ON m.detachment_id = d.id
   WHERE d.client_id = p_client_id
     AND d.status IN ('operational', 'single_post')
     AND m.closed_at IS NULL
$fn$;

CREATE OR REPLACE FUNCTION public.sa_territory_current(p_client_id uuid)
RETURNS TABLE (
  detachment_id    uuid,
  store_name       text,
  store_code       text,
  status           text,
  latitude         double precision,
  longitude        double precision,
  area             text,
  city             text,
  store_region     text,
  ds_id            uuid,
  ds_position      text,
  sa_employee_id   uuid,
  sa_name          text,
  sa_employee_type text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
  SELECT s.detachment_id, s.store_name, s.store_code, s.status, s.latitude, s.longitude, s.area, s.city, s.store_region,
         x.ds_id, x.ds_position, x.sa_employee_id, x.sa_name, x.sa_employee_type
    FROM public.sa_territory_eligible_stores(p_client_id) s
    LEFT JOIN LATERAL (
      SELECT ds.id AS ds_id, ds.position AS ds_position, ds.employee_id AS sa_employee_id,
             e.full_name AS sa_name, e.employee_type AS sa_employee_type
        FROM public.detachment_supervisors ds
        LEFT JOIN public.employees e ON e.id = ds.employee_id
       WHERE ds.detachment_id = s.detachment_id
         AND (ds.position = 'Security Assistant' OR e.employee_type = 'sa')
    ) x ON true
   ORDER BY s.detachment_id, x.ds_id
$fn$;

CREATE OR REPLACE FUNCTION public.sa_territory_homes(p_actor uuid, p_client_id uuid)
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

  IF public.has_admin_tier_role(v_roles) THEN
    RETURN QUERY
    SELECT e.id, e.latitude, e.longitude, e.geocode_precision
      FROM public.employees e
     WHERE e.latitude IS NOT NULL AND e.longitude IS NOT NULL
       AND e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
       AND (
         EXISTS (SELECT 1
                   FROM public.detachment_supervisors ds
                   JOIN public.sa_territory_eligible_stores(p_client_id) s ON s.detachment_id = ds.detachment_id
                  WHERE ds.employee_id = e.id AND ds.position = 'Security Assistant')
         OR (e.employee_type = 'sa'
             AND NOT EXISTS (SELECT 1
                               FROM public.detachment_supervisors ds2
                               JOIN public.detachments d2 ON d2.id = ds2.detachment_id
                              WHERE ds2.employee_id = e.id AND d2.client_id IS DISTINCT FROM p_client_id))
       )
     ORDER BY e.id;
    RETURN;
  END IF;

  IF 'sa' = ANY (v_roles) THEN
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
  END IF;
  RETURN;
END
$fn$;

COMMENT ON FUNCTION public.sa_territory_eligible_stores(uuid) IS
  'Active stores of a client for the SA territory map: status operational/single_post and no closed mcdo_stores link. INVOKER (caller RLS).';
COMMENT ON FUNCTION public.sa_territory_current(uuid) IS
  'One row per eligible store and Security-Assistant-position (or sa-type) supervisor row; an unassigned store is one NULL-employee row. INVOKER (caller RLS).';
COMMENT ON FUNCTION public.sa_territory_homes(uuid, uuid) IS
  'SA home coordinates (personal data) with the privacy rule in SQL: admin tier = the client''s SA holders + free active SAs; an SA = only their own employee; others = nothing. SECURITY DEFINER, service_role only; the caller passes the verified user id.';

REVOKE ALL ON FUNCTION public.sa_territory_homes(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_territory_homes(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.sa_territory_eligible_stores(uuid), public.sa_territory_current(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sa_territory_eligible_stores(uuid), public.sa_territory_current(uuid) TO authenticated, service_role;

-- Postcondition (catalog only, replay-safe): problems accumulate, one raise.
DO $verify_sa_territory_read$
DECLARE
  problems text[] := ARRAY[]::text[];
  f text;
  v_cfg text[];
BEGIN
  FOREACH f IN ARRAY ARRAY['public.sa_territory_eligible_stores(uuid)', 'public.sa_territory_current(uuid)', 'public.sa_territory_homes(uuid,uuid)']
  LOOP
    SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = f::regprocedure;
    IF v_cfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%') THEN
      problems := problems || (f || ' has no pinned search_path')::text;
    END IF;
    IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' executable by anon')::text; END IF;
    IF NOT has_function_privilege('service_role', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' not executable by service_role')::text; END IF;
  END LOOP;
  IF has_function_privilege('authenticated', 'public.sa_territory_homes(uuid,uuid)'::regprocedure, 'EXECUTE') THEN
    problems := problems || 'sa_territory_homes executable by authenticated'::text;
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.sa_territory_homes(uuid,uuid)'::regprocedure) THEN
    problems := problems || 'sa_territory_homes is not SECURITY DEFINER'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid IN ('public.sa_territory_eligible_stores(uuid)'::regprocedure, 'public.sa_territory_current(uuid)'::regprocedure) AND prosecdef) THEN
    problems := problems || 'a read function is SECURITY DEFINER'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.sa_territory_current(uuid)'::regprocedure, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.sa_territory_eligible_stores(uuid)'::regprocedure, 'EXECUTE') THEN
    problems := problems || 'a read function is not executable by authenticated'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_territory_read postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_sa_territory_read$;
