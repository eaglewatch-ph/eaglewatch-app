-- One-shot RPC used by scripts/reseed_employees_from_xls_2026_05_28.py to push
-- a JSON payload of xls rows and run the 4-step match cascade server-side.
--
-- Match cascade (per xls row):
--   1) DB.guard_code == xls.current_code              -> 'direct'
--   2) DB.guard_code IN xls.prev_codes                -> 'prev_code'
--   3) lower(DB.full_name) == lower(xls.name)         -> 'name'
--   4) otherwise                                      -> INSERT new
--
-- For matches 2 and 3, the DB row's old guard_code is archived into
-- employees.previous_guard_codes and guard_code is promoted to the
-- newer code (only when the target isn't already taken).
--
-- Update rules on existing rows:
--   - status:    overwrite from xls
--   - addresses: never touched on existing rows (preserves user-edited)
--   - everything else: COALESCE-fill (NULL/blank only)
--
-- Email sanitization: payload emails that would collide with a DIFFERENT
-- existing employee, or that duplicate within the payload itself, are
-- NULLed before applying, to avoid uniqueness-trigger violations.
--
-- Lifecycle: function persists.  Drop with a follow-up cleanup migration
-- once the reseed is validated and no longer needed.

CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '600s'
AS $$
DECLARE
  v_direct    int := 0;
  v_prev      int := 0;
  v_name      int := 0;
  v_inserted  int := 0;
  v_total     int := 0;
  v_with_atm  int := 0;
  v_with_prev int := 0;
  v_with_sss  int := 0;
  v_with_gend int := 0;
BEGIN
  CREATE TEMP TABLE _roster_in (
    row_id              serial PRIMARY KEY,
    name                text,
    guard_code          text,
    prev_codes          text[] NOT NULL DEFAULT '{}',
    status              text,
    birth_date          date,
    height_feet         int,
    height_inches       int,
    gender              text,
    civil_status        text,
    religion            text,
    educational_attainment text,
    contact_number      text,
    email               text,
    street              text,
    city                text,
    date_hired          date,
    sss_number          text,
    bir_tin             text,
    philhealth_prn      text,
    atm_number          text,
    net_worth           numeric,
    date_resigned       date,
    date_dismissed      date,
    date_backed_out     date,
    awol_date           date,
    matched_employee_id uuid,
    match_via           text
  ) ON COMMIT DROP;

  INSERT INTO _roster_in (
    name, guard_code, prev_codes, status, birth_date, height_feet, height_inches,
    gender, civil_status, religion, educational_attainment, contact_number, email,
    street, city, date_hired, sss_number, bir_tin, philhealth_prn, atm_number,
    net_worth, date_resigned, date_dismissed, date_backed_out, awol_date
  )
  SELECT
    NULLIF(r->>'name',''),
    NULLIF(r->>'guard_code',''),
    COALESCE(ARRAY(SELECT jsonb_array_elements_text(r->'prev_codes')), '{}')::text[],
    NULLIF(r->>'status',''),
    NULLIF(r->>'birth_date','')::date,
    NULLIF(r->>'height_feet','')::int,
    NULLIF(r->>'height_inches','')::int,
    NULLIF(r->>'gender',''),
    NULLIF(r->>'civil_status',''),
    NULLIF(r->>'religion',''),
    NULLIF(r->>'educational_attainment',''),
    NULLIF(r->>'contact_number',''),
    NULLIF(r->>'email',''),
    NULLIF(r->>'street',''),
    NULLIF(r->>'city',''),
    NULLIF(r->>'date_hired','')::date,
    NULLIF(r->>'sss_number',''),
    NULLIF(r->>'bir_tin',''),
    NULLIF(r->>'philhealth_prn',''),
    NULLIF(r->>'atm_number',''),
    NULLIF(r->>'net_worth','')::numeric,
    NULLIF(r->>'date_resigned','')::date,
    NULLIF(r->>'date_dismissed','')::date,
    NULLIF(r->>'date_backed_out','')::date,
    NULLIF(r->>'awol_date','')::date
  FROM jsonb_array_elements(payload) r;

  UPDATE _roster_in i SET matched_employee_id = e.id, match_via = 'direct'
  FROM public.employees e
  WHERE i.guard_code IS NOT NULL AND e.guard_code = i.guard_code;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'prev_code'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON e.guard_code = ANY(i2.prev_codes)
    WHERE i2.matched_employee_id IS NULL
      AND i2.guard_code IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
    ORDER BY i2.row_id, e.guard_code DESC
  ) sub
  WHERE i.row_id = sub.row_id;

  UPDATE _roster_in i SET matched_employee_id = sub.eid, match_via = 'name'
  FROM (
    SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
    FROM _roster_in i2
    JOIN public.employees e ON lower(trim(e.full_name)) = lower(trim(i2.name))
    WHERE i2.matched_employee_id IS NULL
      AND i2.name IS NOT NULL
      AND (
        i2.guard_code IS NULL
        OR NOT EXISTS (SELECT 1 FROM public.employees e2 WHERE e2.guard_code = i2.guard_code)
      )
    ORDER BY i2.row_id, e.created_at ASC
  ) sub
  WHERE i.row_id = sub.row_id;

  -- Sanitize: drop emails that would collide with a DIFFERENT employee
  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.email = i.email
        AND (i.matched_employee_id IS NULL OR e.id <> i.matched_employee_id)
    );

  -- Sanitize: dedupe emails within the xls payload itself (keep first row)
  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND i.row_id > (
      SELECT MIN(i2.row_id) FROM _roster_in i2 WHERE i2.email = i.email
    );

  SELECT
    COUNT(*) FILTER (WHERE match_via = 'direct'),
    COUNT(*) FILTER (WHERE match_via = 'prev_code'),
    COUNT(*) FILTER (WHERE match_via = 'name'),
    COUNT(*) FILTER (WHERE matched_employee_id IS NULL
                     AND (guard_code IS NOT NULL OR name IS NOT NULL))
  INTO v_direct, v_prev, v_name, v_inserted
  FROM _roster_in;

  -- Apply: direct match
  UPDATE public.employees e SET
    status                  = COALESCE(i.status, e.status),
    birth_date              = COALESCE(e.birth_date, i.birth_date),
    height_feet             = COALESCE(e.height_feet, i.height_feet),
    height_inches           = COALESCE(e.height_inches, i.height_inches),
    gender                  = COALESCE(e.gender, i.gender),
    civil_status            = COALESCE(e.civil_status, i.civil_status),
    religion                = COALESCE(e.religion, i.religion),
    educational_attainment  = COALESCE(e.educational_attainment, i.educational_attainment),
    contact_number          = COALESCE(e.contact_number, i.contact_number),
    email                   = COALESCE(e.email, i.email),
    sss_number              = COALESCE(e.sss_number, i.sss_number),
    bir_tin                 = COALESCE(e.bir_tin, i.bir_tin),
    philhealth_prn          = COALESCE(e.philhealth_prn, i.philhealth_prn),
    atm_number              = COALESCE(e.atm_number, i.atm_number),
    with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
    net_worth               = COALESCE(e.net_worth, i.net_worth),
    start_date              = COALESCE(e.start_date, i.date_hired),
    previous_guard_codes    = (
      SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
      FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
      WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
    )
  FROM _roster_in i
  WHERE i.matched_employee_id = e.id AND i.match_via = 'direct';

  -- Apply: prev_code match (promote new code, archive old)
  UPDATE public.employees e SET
    guard_code              = i.guard_code,
    status                  = COALESCE(i.status, e.status),
    birth_date              = COALESCE(e.birth_date, i.birth_date),
    height_feet             = COALESCE(e.height_feet, i.height_feet),
    height_inches           = COALESCE(e.height_inches, i.height_inches),
    gender                  = COALESCE(e.gender, i.gender),
    civil_status            = COALESCE(e.civil_status, i.civil_status),
    religion                = COALESCE(e.religion, i.religion),
    educational_attainment  = COALESCE(e.educational_attainment, i.educational_attainment),
    contact_number          = COALESCE(e.contact_number, i.contact_number),
    email                   = COALESCE(e.email, i.email),
    sss_number              = COALESCE(e.sss_number, i.sss_number),
    bir_tin                 = COALESCE(e.bir_tin, i.bir_tin),
    philhealth_prn          = COALESCE(e.philhealth_prn, i.philhealth_prn),
    atm_number              = COALESCE(e.atm_number, i.atm_number),
    with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
    net_worth               = COALESCE(e.net_worth, i.net_worth),
    start_date              = COALESCE(e.start_date, i.date_hired),
    previous_guard_codes    = (
      SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
      FROM unnest(
        COALESCE(e.previous_guard_codes, '{}'::text[])
        || COALESCE(i.prev_codes, '{}'::text[])
        || CASE WHEN e.guard_code IS NOT NULL AND e.guard_code <> i.guard_code
                THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
      ) c
      WHERE c IS NOT NULL AND c <> '' AND c <> i.guard_code
    )
  FROM _roster_in i
  WHERE i.matched_employee_id = e.id AND i.match_via = 'prev_code';

  -- Apply: name match (promote xls code if present, archive old)
  UPDATE public.employees e SET
    guard_code              = COALESCE(i.guard_code, e.guard_code),
    status                  = COALESCE(i.status, e.status),
    birth_date              = COALESCE(e.birth_date, i.birth_date),
    height_feet             = COALESCE(e.height_feet, i.height_feet),
    height_inches           = COALESCE(e.height_inches, i.height_inches),
    gender                  = COALESCE(e.gender, i.gender),
    civil_status            = COALESCE(e.civil_status, i.civil_status),
    religion                = COALESCE(e.religion, i.religion),
    educational_attainment  = COALESCE(e.educational_attainment, i.educational_attainment),
    contact_number          = COALESCE(e.contact_number, i.contact_number),
    email                   = COALESCE(e.email, i.email),
    sss_number              = COALESCE(e.sss_number, i.sss_number),
    bir_tin                 = COALESCE(e.bir_tin, i.bir_tin),
    philhealth_prn          = COALESCE(e.philhealth_prn, i.philhealth_prn),
    atm_number              = COALESCE(e.atm_number, i.atm_number),
    with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
    net_worth               = COALESCE(e.net_worth, i.net_worth),
    start_date              = COALESCE(e.start_date, i.date_hired),
    previous_guard_codes    = (
      SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
      FROM unnest(
        COALESCE(e.previous_guard_codes, '{}'::text[])
        || COALESCE(i.prev_codes, '{}'::text[])
        || CASE WHEN i.guard_code IS NOT NULL AND e.guard_code IS NOT NULL
                    AND e.guard_code <> i.guard_code
                THEN ARRAY[e.guard_code] ELSE '{}'::text[] END
      ) c
      WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(i.guard_code, '')
    )
  FROM _roster_in i
  WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

  -- Insert new
  INSERT INTO public.employees (
    employee_type, guard_code, full_name, status,
    birth_date, height_feet, height_inches, gender, civil_status, religion,
    educational_attainment, contact_number, email,
    street, city,
    sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
    start_date, previous_guard_codes
  )
  SELECT
    'guard',
    i.guard_code,
    i.name,
    COALESCE(i.status, 'for_interview'),
    i.birth_date, i.height_feet, i.height_inches, i.gender, i.civil_status, i.religion,
    i.educational_attainment, i.contact_number, i.email,
    i.street, i.city,
    i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
    i.date_hired,
    COALESCE(i.prev_codes, '{}'::text[])
  FROM _roster_in i
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

  SELECT
    COUNT(*) FILTER (WHERE employee_type='guard'),
    COUNT(*) FILTER (WHERE employee_type='guard' AND atm_number IS NOT NULL),
    COUNT(*) FILTER (WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0),
    COUNT(*) FILTER (WHERE employee_type='guard' AND sss_number IS NOT NULL),
    COUNT(*) FILTER (WHERE employee_type='guard' AND gender IS NOT NULL)
  INTO v_total, v_with_atm, v_with_prev, v_with_sss, v_with_gend
  FROM public.employees;

  RETURN jsonb_build_object(
    'match', jsonb_build_object(
      'direct', v_direct, 'prev_code', v_prev, 'name', v_name, 'inserted', v_inserted
    ),
    'post', jsonb_build_object(
      'total_guards', v_total, 'with_atm', v_with_atm, 'with_prev_codes', v_with_prev,
      'with_sss', v_with_sss, 'with_gender', v_with_gend
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb) TO service_role;
