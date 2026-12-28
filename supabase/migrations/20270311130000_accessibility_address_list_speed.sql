-- 20270311130000_accessibility_address_list_speed.sql
--
-- WHY. accessibility_address_hr_list (the "Needs an HR check" list) hit the 8 s statement timeout now and then. Two helpers of 20270120120200 cost it:
--   * _aac_shared_count: under a generic plan Postgres runs the filters cheapest first, and the two city keys (option-list lookups on both sides) were
--     rated cheapest, so they ran for every active employee, once per listed row.
--   * _aac_actor_employee: `p_actor = ANY (linked_user_ids)` cannot use the GIN index, so the whole employees table was read once per checker per
--     waiting guard.
-- Also: the notification settings page still described the HR flag notice with the tab's old name ("Address flags", now "Profile flags").
--
-- WHAT. Both functions replaced with the same signature and the same result for every input; grants restated. One description in notification_registry
-- (admin / accessibility_address_flag_opened) reworded; no row is not an error. No other object and no new index (an expression index on employees using
-- _aac_clean would break writes by session roles, which cannot execute it).
--
-- ROLLBACK. Re-run the two CREATE OR REPLACE FUNCTION bodies (_aac_actor_employee, _aac_shared_count) from 20270120120200. Old description of the
-- registry row: 'A supervisor flagged an address update. Open Address flags to review and rule.'

-- `@>` (not `= ANY`) so the planner can combine idx_employees_user_id with the GIN index on linked_user_ids.
CREATE OR REPLACE FUNCTION public._aac_actor_employee(p_actor uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  WITH m AS (
    SELECT e.id, (e.user_id = p_actor) AS is_primary
      FROM public.employees e
     WHERE p_actor IS NOT NULL AND (e.user_id = p_actor OR e.linked_user_ids @> ARRAY[p_actor])
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM m WHERE is_primary) THEN (SELECT id FROM m WHERE is_primary ORDER BY id LIMIT 1)
    WHEN (SELECT count(*) FROM m) = 1 THEN (SELECT id FROM m)
    ELSE NULL
  END
$fn$;

-- The typed address is cleaned once (`me`). The CASE, not a chain of AND, is what fixes the order: street, then barangay, and the city key only for a
-- row that already matches both (the planner may reorder AND terms by cost, never CASE branches).
CREATE OR REPLACE FUNCTION public._aac_shared_count(p_employee uuid, p_street text, p_barangay text, p_city text) RETURNS integer
LANGUAGE sql STABLE SET search_path = ''
AS $fn$
  WITH me AS MATERIALIZED (
    SELECT lower(public._aac_clean(p_street)) AS street, lower(public._aac_clean(p_barangay)) AS barangay, public._aac_city_key(p_city) AS city
  )
  SELECT CASE WHEN me.street IS NULL THEN 0 ELSE
    (SELECT count(*)::integer FROM public.employees o
      WHERE o.id <> p_employee
        AND o.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
        AND CASE WHEN lower(public._aac_clean(o.street)) IS DISTINCT FROM me.street THEN false
                 WHEN lower(public._aac_clean(o.barangay)) IS DISTINCT FROM me.barangay THEN false
                 ELSE public._aac_city_key(o.city) IS NOT DISTINCT FROM me.city END)
  END FROM me
$fn$;

REVOKE ALL ON FUNCTION public._aac_actor_employee(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._aac_shared_count(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._aac_actor_employee(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._aac_shared_count(uuid, text, text, text) TO service_role;

UPDATE public.notification_registry
   SET description = 'A supervisor flagged an address update. Open Profile flags to review and rule.'
 WHERE source = 'admin' AND key = 'accessibility_address_flag_opened';
