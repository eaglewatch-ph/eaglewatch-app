-- Narrow the three `select e.*` views over public.employees to explicit column
-- lists.
--
-- WHY THIS MUST LAND BEFORE THE COLUMN GRANT. A `security_invoker` view is
-- permission-checked against every column in its OWN target list, not against
-- the columns the caller asked for. Measured on prod inside a rolled-back
-- transaction: `select id, full_name from v_employees_with_effective_detachment`
-- returned `42501 permission denied for table employees` under a 28-column
-- grant, even though both columns selected were granted. So the moment the
-- column grant lands, all three of these views 42501 for every signed-in user —
-- taking the HR employees masterlist, the dashboard name-hygiene card and the
-- profile-completeness card down with them — unless they are narrowed first.
--
-- ---------------------------------------------------------------------------
-- "select e.*" IS NOT WHAT IS DEPLOYED, AND THAT MATTERS
-- ---------------------------------------------------------------------------
-- Postgres expands `*` at CREATE time. Read back with pg_get_viewdef, all three
-- carry a fully enumerated target list frozen at the moment they were created.
-- Measured from pg_depend on prod (the same catalog the permission check walks),
-- each still DEPENDS on this many distinct public.employees columns:
--   v_employees_with_effective_detachment   97   (and exposes 102 of its own)
--   v_employee_name_hygiene                 91   (exposes 10)
--   v_employee_profile_completeness        102   (exposes 6)
-- The last two are the instructive ones: both expose a handful of columns and
-- both are checked against ~100, because the width is in an inner subquery the
-- caller never sees. The effect is identical to `e.*`
-- (every one of those columns is permission-checked) but the consequence for
-- this migration is not — there is no star to replace, so each view is rewritten
-- from the LIVE definition read out of the catalog, never from the migration
-- files. A `CREATE OR REPLACE VIEW` in an earlier PR may have changed behaviour
-- the files no longer describe.
--
-- ---------------------------------------------------------------------------
-- COLUMN NEEDS, DERIVED FROM THE ACTUAL CONSUMERS (not guessed)
-- ---------------------------------------------------------------------------
-- v_employees_with_effective_detachment — 3 consumers:
--   list/page.tsx (SELECT const + every filter/order predicate, including
--   lib/experience/band-filter.ts), list/bulk-actions.ts, export-loader.ts.
--   Base columns they reach, directly or through a predicate: id, full_name,
--   guard_code, previous_guard_codes, employee_type, position, status,
--   is_non_confirming, start_date, end_date, detachment_id,
--   awol_notice_sequence. All twelve are in AUTHENTICATED_EMPLOYEE_COLUMNS.
--   The view is given the FULL keep-list rather than just those twelve: every
--   keep-list column is granted to `authenticated` by definition, so exposing
--   them costs nothing, and it means this view can never again be the reason a
--   read fails. 97 base columns -> 30.
--
-- v_employee_name_hygiene — 1 consumer,
--   lib/dashboard/anomalies/rules/name-hygiene.ts:43, selecting
--   `id, full_name, guard_code, reasons` and ordering by `id`. The `reasons`
--   array itself reads suffix, first_name, middle_name, last_name, full_name,
--   guard_code and status. 91 base columns -> 9, all in the keep-list.
--
-- v_employee_profile_completeness — 102 base columns -> 9.
--   ⚠️ The plan recorded "no TS consumer found" and proposed revoking the grant
--   instead of rewriting. That is WRONG and was caught by re-checking:
--   lib/dashboard/anomalies/rules/profile-completeness.ts:50 reads it. Revoking
--   would have silently emptied the profile-completeness dashboard card — the
--   rule catches its own failure and renders `unavailable: true` rather than
--   throwing, so the breakage would have looked like "no anomalies today".
--
--   ⚠️ THIS VIEW IS A PR4 BLOCKER, recorded here so it is not rediscovered
--   later. Its `missing` array is computed from gender, contact_number and
--   birth_date — three columns that are NOT in the keep-list and are only still
--   readable because Tier C is deferred to PR4. When PR4 closes them this view
--   stops working, and the fix is not another column: the view reports WHICH
--   fields are blank and never exposes a value, so it wants to run as its owner.
--   That collides with `npm run lint:invoker`, so it needs a deliberate,
--   documented exemption or a SECURITY DEFINER function — a PR4 decision, not a
--   change to smuggle in here.
--
-- Every other clause of all three views is preserved verbatim from the live
-- definition: the interval-merge CTEs, the LATERAL last-closed-episode join,
-- the WHERE filters, and the derived columns.
--
-- ---------------------------------------------------------------------------
-- 🚨 DROP + CREATE, NOT CREATE OR REPLACE — AND NOT BY PREFERENCE
-- ---------------------------------------------------------------------------
-- CREATE OR REPLACE VIEW can only ADD columns at the end of the target list; it
-- refuses to remove one ("cannot drop columns from view"). This migration
-- narrows all three, so CREATE OR REPLACE cannot
-- express it at all and every one of the three statements would have failed.
--
-- DROP VIEW is plain, NOT CASCADE, on purpose: nothing depends on these three
-- today (checked against pg_depend — zero dependent relations), and if that ever
-- changes the DROP must fail loudly rather than quietly taking a dependent view
-- with it.
--
-- DROP discards the ACL and the reloptions along with the view, so the
-- `ALTER VIEW … SET (security_invoker = true)` and the GRANTs below are
-- load-bearing rather than defensive: without them the views come back running
-- as `postgres` — which would defeat the entire column grant, the exact
-- regression reference_view_replace_reverts_later_fix records — and unreadable
-- by the app. `npm run lint:invoker` catches the first, and the DO block at the
-- end of this file asserts both.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. v_employees_with_effective_detachment
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS public.v_employees_with_effective_detachment;
CREATE VIEW public.v_employees_with_effective_detachment AS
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
     LEFT JOIN x_out_sum xout ON xout.employee_id = e.id
  WHERE e.employee_type IS DISTINCT FROM 'office'::text;

ALTER VIEW public.v_employees_with_effective_detachment SET (security_invoker = true);
REVOKE ALL ON public.v_employees_with_effective_detachment FROM anon;
GRANT SELECT ON public.v_employees_with_effective_detachment TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. v_employee_name_hygiene
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS public.v_employee_name_hygiene;
CREATE VIEW public.v_employee_name_hygiene AS
 SELECT id,
    guard_code,
    full_name,
    first_name,
    middle_name,
    last_name,
    suffix,
    status,
    employee_type,
    reasons
   FROM ( SELECT e_1.id,
            e_1.guard_code,
            e_1.full_name,
            e_1.first_name,
            e_1.middle_name,
            e_1.last_name,
            e_1.suffix,
            e_1.status,
            e_1.employee_type,
            array_remove(ARRAY[
                CASE
                    WHEN e_1.suffix IS NOT NULL AND (regexp_replace(lower(TRIM(BOTH FROM e_1.suffix)), '\.'::text, ''::text, 'g'::text) <> ALL (ARRAY['jr'::text, 'sr'::text, 'i'::text, 'ii'::text, 'iii'::text, 'iv'::text, 'v'::text, 'vi'::text, 'vii'::text, 'viii'::text])) THEN 'bad_suffix'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN e_1.first_name ~ '\s[A-Za-z]\.?\s*$'::text THEN 'glued_initial'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN e_1.first_name ~ '\s\s'::text OR e_1.middle_name ~ '\s\s'::text OR e_1.last_name ~ '\s\s'::text OR e_1.full_name ~ '\s\s'::text THEN 'double_space'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN e_1.first_name ~ '^[[:upper:]]{4,}$'::text OR e_1.middle_name ~ '^[[:upper:]]{4,}$'::text OR e_1.last_name ~ '^[[:upper:]]{4,}$'::text THEN 'all_caps'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN e_1.first_name ~ '^[a-z]'::text OR e_1.middle_name ~ '^[a-z]'::text OR e_1.last_name ~ '^[a-z]'::text THEN 'lowercase_start'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN COALESCE(TRIM(BOTH FROM e_1.full_name), ''::text) = ''::text THEN 'missing_full_name'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN COALESCE(TRIM(BOTH FROM e_1.guard_code), ''::text) = ''::text AND (e_1.status <> ALL (ARRAY['dismissed'::text, 'backout'::text, 'resigned'::text, 'awol_permanent'::text, 'deceased'::text])) THEN 'missing_guard_code'::text
                    ELSE NULL::text
                END], NULL::text) AS reasons
           FROM employees e_1) e
  WHERE array_length(reasons, 1) > 0;

ALTER VIEW public.v_employee_name_hygiene SET (security_invoker = true);
REVOKE ALL ON public.v_employee_name_hygiene FROM anon;
GRANT SELECT ON public.v_employee_name_hygiene TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. v_employee_profile_completeness
-- ---------------------------------------------------------------------------
-- Narrowed 102 -> 9. Three of the nine (gender, contact_number, birth_date) are
-- NOT in the keep-list; see the PR4-blocker note in the header.
DROP VIEW IF EXISTS public.v_employee_profile_completeness;
CREATE VIEW public.v_employee_profile_completeness AS
 SELECT id,
    guard_code,
    full_name,
    status,
    employee_type,
    missing
   FROM ( SELECT e_1.id,
            e_1.guard_code,
            e_1.full_name,
            e_1.status,
            e_1.employee_type,
            array_remove(ARRAY[
                CASE
                    WHEN e_1.gender IS NULL OR btrim(e_1.gender) = ''::text THEN 'gender'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN e_1.contact_number IS NULL OR btrim(e_1.contact_number) = ''::text THEN 'contact'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN e_1.birth_date IS NULL THEN 'birth_date'::text
                    ELSE NULL::text
                END,
                CASE
                    WHEN e_1.start_date IS NULL THEN 'hire_date'::text
                    ELSE NULL::text
                END], NULL::text) AS missing
           FROM employees e_1
          WHERE (e_1.status <> ALL (ARRAY['dismissed'::text, 'backout'::text, 'resigned'::text, 'awol_permanent'::text, 'deceased'::text])) AND upper(COALESCE(e_1.guard_code, ''::text)) !~~ 'TEST%'::text) e
  WHERE array_length(missing, 1) > 0;

ALTER VIEW public.v_employee_profile_completeness SET (security_invoker = true);
REVOKE ALL ON public.v_employee_profile_completeness FROM anon;
GRANT SELECT ON public.v_employee_profile_completeness TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Fail loud rather than ship a view that silently runs as its owner.
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  v          text;
  views      text[] := ARRAY[
    'v_employees_with_effective_detachment',
    'v_employee_name_hygiene',
    'v_employee_profile_completeness'];
  n_base     int;
  not_inv    text := '';
  lost_auth  text := '';
  still_anon text := '';
  widest     int := 0;
BEGIN
  FOREACH v IN ARRAY views LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = v
        AND c.reloptions @> ARRAY['security_invoker=true']
    ) THEN
      not_inv := not_inv || ' ' || v;
    END IF;
    IF NOT has_table_privilege('authenticated', 'public.' || v, 'select') THEN
      lost_auth := lost_auth || ' ' || v;
    END IF;
    IF has_table_privilege('anon', 'public.' || v, 'select') THEN
      still_anon := still_anon || ' ' || v;
    END IF;

    -- THE POINT OF THE WHOLE MIGRATION, asserted rather than assumed: how many
    -- DISTINCT public.employees columns does this view still depend on? This is
    -- read from pg_depend, which is the same thing the permission check walks —
    -- so it cannot be satisfied by a target list that merely looks narrow while
    -- a WHERE clause still reaches a closed column.
    SELECT count(DISTINCT a.attname) INTO n_base
    FROM pg_depend d
    JOIN pg_rewrite r ON r.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
    JOIN pg_class vc ON vc.oid = r.ev_class
    JOIN pg_namespace vn ON vn.oid = vc.relnamespace
    JOIN pg_class src ON src.oid = d.refobjid
    JOIN pg_namespace sn ON sn.oid = src.relnamespace
    JOIN pg_attribute a ON a.attrelid = src.oid AND a.attnum = d.refobjsubid
    WHERE vn.nspname = 'public' AND vc.relname = v
      AND sn.nspname = 'public' AND src.relname = 'employees'
      AND d.refobjsubid > 0;

    IF n_base > widest THEN widest := n_base; END IF;

    -- Each view was measured at 97, 91 and 102 base columns before this
    -- migration; the narrowed widest is 30. This is a "did it narrow AT ALL"
    -- smoke check, not a width policy, so it carries headroom deliberately:
    -- pinned at 31 it sat exactly on the widest view, and a later, entirely
    -- legitimate widening — adding one more KEEP-LIST column, which costs
    -- nothing because every keep-list column is granted — would have tripped an
    -- assertion in whatever migration re-created the view, for no defect.
    -- The per-column proof is not here: it is the dark-relation and static
    -- policy arms of 20260908030000, which check the actual grant.
    IF n_base > 45 THEN
      RAISE EXCEPTION
        'view % still depends on % distinct public.employees columns (expected <= 45) — it did not narrow, and it will 42501 for every signed-in user once the column grant lands',
        v, n_base;
    END IF;
  END LOOP;

  IF not_inv <> '' THEN
    RAISE EXCEPTION 'security_invoker was dropped by CREATE OR REPLACE on:% — these views would run as their owner and bypass the column grant entirely', not_inv;
  END IF;
  IF lost_auth <> '' THEN
    RAISE EXCEPTION 'authenticated lost SELECT on:% — the HR masterlist and the dashboard anomaly cards would go dark', lost_auth;
  END IF;
  IF still_anon <> '' THEN
    RAISE EXCEPTION 'anon still holds SELECT on:%', still_anon;
  END IF;

  -- POSITIVE CONTROL. Every assertion above is a NOT-condition, and all three
  -- would pass just as happily if this pg_depend query were simply returning
  -- nothing — a broken query and a perfectly narrowed view are indistinguishable
  -- at zero. A view that reads no employees column at all is not a thing any of
  -- these three could be, so a widest of 0 means the measurement is broken.
  IF widest = 0 THEN
    RAISE EXCEPTION 'the pg_depend column probe returned 0 for every view — the probe is broken, not the views';
  END IF;

  RAISE NOTICE 'three employees views narrowed; widest now depends on % base columns (was 102)', widest;
END
$verify$;

COMMIT;
