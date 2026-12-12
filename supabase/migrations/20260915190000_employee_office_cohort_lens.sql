-- An Office lens on the employee masterlist.
--
-- The 13 head-office records (employee_type = 'office' — Administrator /
-- Department Manager / Super Admin) were filtered out of the masterlist's view
-- AND its status-count RPC entirely, so they were invisible and uneditable in
-- HR: the only place they surfaced at all was the Training dashboard's Office
-- staff lens. That filter was the right call when 'office' was an accident of
-- the position map; now that it is a real EmployeeType (#1147) the cohort
-- deserves a deliberate lens instead of a hard exclusion.
--
-- The exclusion does not disappear — it MOVES from the data layer to the
-- caller, where it becomes the DEFAULT of a cohort axis rather than an absolute.
-- That mirrors the Training dashboard's split (`matchesAudience`,
-- lib/training/dashboard-state.ts): a total partition, so every row resolves to
-- exactly one cohort and none can be dropped by both lenses or shown by both.
-- Guard headcounts are unaffected — the default arm reproduces the old
-- predicate exactly (employee_type is NOT NULL on this table, 0 nulls measured,
-- so `<> 'office'` and `IS DISTINCT FROM 'office'` are the same set).
--
-- The view body below is taken from the LIVE catalog (pg_get_viewdef), not from
-- the migration files — see the header of 20260907250000_narrow_employee_star_views
-- for why that matters here: a CREATE OR REPLACE VIEW in an earlier PR can have
-- changed behaviour the .sql files no longer describe. The ONLY edit is the
-- removal of the trailing WHERE clause.

-- ---------------------------------------------------------------------------
-- 1. The view stops hard-filtering the office cohort.
-- ---------------------------------------------------------------------------
-- CREATE OR REPLACE VIEW (not DROP+CREATE) so the existing ACL survives; the
-- security_invoker reloption is restated explicitly so a from-zero replay
-- cannot land an invoker-less view (npm run lint:invoker).
CREATE OR REPLACE VIEW public.v_employees_with_effective_detachment
WITH (security_invoker = true) AS
 WITH xparams AS (
         SELECT (now() AT TIME ZONE 'Asia/Manila'::text)::date AS today
        ), x_ew_ivals AS (
         SELECT ep.employee_id,
            ep.start_date AS s,
                CASE
                    WHEN ep.exit_reason IS NULL THEN xp.today
                    ELSE COALESCE(ep.end_date, xp.today)
                END AS e_end
           FROM employee_employment_episodes ep
             CROSS JOIN xparams xp
          WHERE ep.start_date IS NOT NULL
        ), x_ew_ordered AS (
         SELECT x_ew_ivals.employee_id,
            x_ew_ivals.s,
            x_ew_ivals.e_end,
            max(x_ew_ivals.e_end) OVER (PARTITION BY x_ew_ivals.employee_id ORDER BY x_ew_ivals.s, x_ew_ivals.e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
           FROM x_ew_ivals
        ), x_ew_grouped AS (
         SELECT x_ew_ordered.employee_id,
            x_ew_ordered.s,
            x_ew_ordered.e_end,
            sum(
                CASE
                    WHEN x_ew_ordered.prev_max IS NULL OR x_ew_ordered.s > x_ew_ordered.prev_max THEN 1
                    ELSE 0
                END) OVER (PARTITION BY x_ew_ordered.employee_id ORDER BY x_ew_ordered.s, x_ew_ordered.e_end) AS island
           FROM x_ew_ordered
        ), x_ew_islands AS (
         SELECT x_ew_grouped.employee_id,
            min(x_ew_grouped.s) AS s,
            max(x_ew_grouped.e_end) AS e_end
           FROM x_ew_grouped
          GROUP BY x_ew_grouped.employee_id, x_ew_grouped.island
        ), x_ew_sum AS (
         SELECT x_ew_islands.employee_id,
            sum(GREATEST(x_ew_islands.e_end - x_ew_islands.s, 0))::integer AS ew_days
           FROM x_ew_islands
          GROUP BY x_ew_islands.employee_id
        ), x_out_ivals AS (
         SELECT pe.employee_id,
            pe.start_date AS s,
            pe.end_date AS e_end
           FROM employee_prior_employment pe
          WHERE pe.start_date IS NOT NULL AND pe.end_date IS NOT NULL AND pe.end_date >= pe.start_date
        ), x_out_ordered AS (
         SELECT x_out_ivals.employee_id,
            x_out_ivals.s,
            x_out_ivals.e_end,
            max(x_out_ivals.e_end) OVER (PARTITION BY x_out_ivals.employee_id ORDER BY x_out_ivals.s, x_out_ivals.e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
           FROM x_out_ivals
        ), x_out_grouped AS (
         SELECT x_out_ordered.employee_id,
            x_out_ordered.s,
            x_out_ordered.e_end,
            sum(
                CASE
                    WHEN x_out_ordered.prev_max IS NULL OR x_out_ordered.s > x_out_ordered.prev_max THEN 1
                    ELSE 0
                END) OVER (PARTITION BY x_out_ordered.employee_id ORDER BY x_out_ordered.s, x_out_ordered.e_end) AS island
           FROM x_out_ordered
        ), x_out_islands AS (
         SELECT x_out_grouped.employee_id,
            min(x_out_grouped.s) AS s,
            max(x_out_grouped.e_end) AS e_end
           FROM x_out_grouped
          GROUP BY x_out_grouped.employee_id, x_out_grouped.island
        ), x_out_sum AS (
         SELECT x_out_islands.employee_id,
            sum(GREATEST(x_out_islands.e_end - x_out_islands.s, 0))::integer AS out_days
           FROM x_out_islands
          GROUP BY x_out_islands.employee_id
        )
 SELECT e.id,
    e.user_id,
    e.linked_user_ids,
    e.person_group_id,
    e.guard_code,
    e.previous_guard_codes,
    e.full_name,
    e.full_name_unaccent,
    e.first_name,
    e.middle_name,
    e.last_name,
    e.suffix,
    e.employee_type,
    e.employment_type,
    e."position",
    e.shift,
    e.status,
    e.is_non_confirming,
    e.is_placeholder,
    e.detachment_id,
    e.store_id,
    e.area,
    e.photo_url,
    e.start_date,
    e.end_date,
    e.created_at,
    e.awol_notice_sequence,
    e.license_expiry_date,
    e.training_enrollment_synced_at,
    e.latest_uniform_release,
    COALESCE(e.detachment_id, lce.detachment_id) AS effective_detachment_id,
    COALESCE(dc.name, dl.name) AS effective_detachment_name,
        CASE
            WHEN e.employee_type = 'guard'::text THEN COALESCE(xew.ew_days,
            CASE
                WHEN NOT (EXISTS ( SELECT 1
                   FROM employee_employment_episodes e2
                  WHERE e2.employee_id = e.id)) AND e.start_date IS NOT NULL THEN GREATEST(
                CASE
                    WHEN e.status = ANY (ARRAY['dismissed'::text, 'backout'::text, 'resigned'::text, 'awol_permanent'::text, 'deceased'::text]) THEN COALESCE(e.end_date, xp2.today)
                    ELSE xp2.today
                END - e.start_date, 0)
                ELSE 0
            END)
            ELSE NULL::integer
        END AS experience_ew_days,
        CASE
            WHEN e.employee_type = 'guard'::text THEN COALESCE(xout.out_days, 0)
            ELSE NULL::integer
        END AS experience_outside_days,
        CASE
            WHEN e.employee_type = 'guard'::text THEN (EXISTS ( SELECT 1
               FROM employee_employment_episodes e3
              WHERE e3.employee_id = e.id AND e3.start_date IS NOT NULL)) OR e.start_date IS NOT NULL
            ELSE NULL::boolean
        END AS experience_has_usable_start
   FROM employees e
     CROSS JOIN xparams xp2
     LEFT JOIN detachments dc ON dc.id = e.detachment_id
     LEFT JOIN LATERAL ( SELECT ep.detachment_id
           FROM employee_employment_episodes ep
          WHERE ep.employee_id = e.id AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
          ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
         LIMIT 1) lce ON e.detachment_id IS NULL
     LEFT JOIN detachments dl ON dl.id = lce.detachment_id
     LEFT JOIN x_ew_sum xew ON xew.employee_id = e.id
     LEFT JOIN x_out_sum xout ON xout.employee_id = e.id;
-- ^ The office WHERE used to live here. The cohort predicate is now the
--   caller's, defaulting to the field workforce. See lib/employees/list-filter.

-- Restated for the from-zero replay; CREATE OR REPLACE VIEW left them intact
-- on the live database.
GRANT SELECT ON public.v_employees_with_effective_detachment TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. The status-count RPC becomes cohort-aware.
-- ---------------------------------------------------------------------------
-- DROP first, deliberately: adding a defaulted parameter with CREATE OR REPLACE
-- would create a second, overloaded function and leave `rpc(...)` with no
-- arguments ambiguous. Dropping a function resets its ACL to the default, which
-- on this database is how `anon` acquires EXECUTE on a SECURITY DEFINER
-- function — so the grants are restated explicitly below. The live ACL before
-- this migration was postgres + service_role only (both call sites use the
-- service-role client; requireAdmin() on the page is what authorizes).
DROP FUNCTION IF EXISTS public.get_employee_status_counts();

CREATE OR REPLACE FUNCTION public.get_employee_status_counts(p_cohort text DEFAULT 'field')
 RETURNS TABLE(status text, total bigint, non_confirming bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  if p_cohort is null or p_cohort not in ('field', 'office') then
    raise exception 'unknown employee cohort: %', coalesce(p_cohort, '(null)')
      using errcode = '22023';
  end if;
  return query
  select e.status::text, count(*)::bigint, count(*) filter (where e.is_non_confirming)::bigint
  from public.employees e
  -- Total partition, same shape as matchesAudience: 'office' asks for the
  -- office rows, anything else asks for everyone who is not one. The default
  -- ('field') reproduces the old `employee_type is distinct from 'office'`
  -- predicate exactly, so every existing caller keeps its numbers.
  where (p_cohort = 'office') = (e.employee_type = 'office')
  group by e.status;
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.get_employee_status_counts(text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_employee_status_counts(text) TO service_role;
