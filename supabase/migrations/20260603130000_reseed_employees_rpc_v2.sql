-- Reseed RPC v2 — used by scripts/reseed_employees_from_xls_2026_06_03.py to push
-- a JSON payload of xls rows and run the 4-step match cascade server-side.
--
-- Changes vs v1 (20260527164224_reseed_employees_rpc.sql):
--   1) POLICY: "Sheet is the master." For existing (matched) guards, the xls now
--      WINS on every imported field when it carries a value — COALESCE(incoming,
--      existing) instead of v1's COALESCE(existing, incoming) fill-blanks-only.
--      A BLANK xls cell never nulls an existing value (we only overwrite when the
--      sheet has data). Carve-outs preserved from v1:
--        - addresses (street/city): never touched on existing rows (guards may
--          have self-updated via the accessibility report). Set on INSERT only.
--        - previous_guard_codes: additive union (unchanged).
--   2) DETACHMENT SYNC: new staging col detachment_id (resolved client-side by the
--      script via confident name match). Synced into employees.detachment_id
--      (sheet wins when resolved; unresolved rows leave placement untouched).
--      Applied on all three match paths + INSERT-new.
--   3) DRY-RUN: new p_apply arg (default false). When false, runs the match cascade
--      + computes per-field "would change" counts and sample diffs, and returns
--      WITHOUT mutating employees (temp table is ON COMMIT DROP). When true, also
--      applies the updates/inserts. Either way returns the change stats so the
--      ship report can show them.
--
-- Email sanitization (unchanged): payload emails that would collide with a
-- DIFFERENT existing employee, or that duplicate within the payload itself, are
-- NULLed before applying, to avoid the uniqueness-trigger violation.
--
-- Lifecycle: one-shot reseed tool; safe to drop in a later cleanup migration.

-- v1 was _reseed_employees_run(jsonb); the new arg list is a different signature,
-- so drop first to avoid an ambiguous overload.
DROP FUNCTION IF EXISTS public._reseed_employees_run(jsonb);

CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false)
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
  v_changes   jsonb := '{}'::jsonb;
  v_status_tr jsonb := '[]'::jsonb;
  v_samp_stat jsonb := '[]'::jsonb;
  v_samp_det  jsonb := '[]'::jsonb;
  v_code_supp int := 0;
  v_samp_code jsonb := '[]'::jsonb;
  v_post      jsonb := null;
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
    detachment_id       uuid,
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
    net_worth, detachment_id, date_resigned, date_dismissed, date_backed_out, awol_date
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
    NULLIF(r->>'detachment_id','')::uuid,
    NULLIF(r->>'date_resigned','')::date,
    NULLIF(r->>'date_dismissed','')::date,
    NULLIF(r->>'date_backed_out','')::date,
    NULLIF(r->>'awol_date','')::date
  FROM jsonb_array_elements(payload) r;

  -- Step 1: direct guard_code match
  UPDATE _roster_in i SET matched_employee_id = e.id, match_via = 'direct'
  FROM public.employees e
  WHERE i.guard_code IS NOT NULL AND e.guard_code = i.guard_code;

  -- Step 2: prev_code match (unmatched + no target-code conflict)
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

  -- Step 3: name match (still-unmatched, prefer oldest DB record)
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

  -- ----------------------------------------------------------------------
  -- Change stats (computed BEFORE applying, on matched rows). "Would change"
  -- = sheet has a value AND it differs from the current DB value.
  -- ----------------------------------------------------------------------
  SELECT jsonb_build_object(
    'matched',          count(*),
    'status',           count(*) FILTER (WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),
    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id),
    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL),
    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id),
    'gender',           count(*) FILTER (WHERE i.gender IS NOT NULL AND i.gender IS DISTINCT FROM e.gender),
    'civil_status',     count(*) FILTER (WHERE i.civil_status IS NOT NULL AND i.civil_status IS DISTINCT FROM e.civil_status),
    'religion',         count(*) FILTER (WHERE i.religion IS NOT NULL AND i.religion IS DISTINCT FROM e.religion),
    'birth_date',       count(*) FILTER (WHERE i.birth_date IS NOT NULL AND i.birth_date IS DISTINCT FROM e.birth_date),
    'educational_attainment', count(*) FILTER (WHERE i.educational_attainment IS NOT NULL AND i.educational_attainment IS DISTINCT FROM e.educational_attainment),
    'contact_number',   count(*) FILTER (WHERE i.contact_number IS NOT NULL AND i.contact_number IS DISTINCT FROM e.contact_number),
    'email',            count(*) FILTER (WHERE i.email IS NOT NULL AND i.email IS DISTINCT FROM e.email),
    'sss_number',       count(*) FILTER (WHERE i.sss_number IS NOT NULL AND i.sss_number IS DISTINCT FROM e.sss_number),
    'bir_tin',          count(*) FILTER (WHERE i.bir_tin IS NOT NULL AND i.bir_tin IS DISTINCT FROM e.bir_tin),
    'philhealth_prn',   count(*) FILTER (WHERE i.philhealth_prn IS NOT NULL AND i.philhealth_prn IS DISTINCT FROM e.philhealth_prn),
    'atm_number',       count(*) FILTER (WHERE i.atm_number IS NOT NULL AND i.atm_number IS DISTINCT FROM e.atm_number),
    'net_worth',        count(*) FILTER (WHERE i.net_worth IS NOT NULL AND i.net_worth IS DISTINCT FROM e.net_worth),
    'start_date',       count(*) FILTER (WHERE i.date_hired IS NOT NULL AND i.date_hired IS DISTINCT FROM e.start_date),
    'height',           count(*) FILTER (WHERE (i.height_feet IS NOT NULL AND i.height_feet IS DISTINCT FROM e.height_feet)
                                            OR (i.height_inches IS NOT NULL AND i.height_inches IS DISTINCT FROM e.height_inches))
  )
  INTO v_changes
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id;

  -- Top status transitions (existing -> sheet) for matched rows
  SELECT COALESCE(jsonb_agg(t ORDER BY (t->>'n')::int DESC), '[]'::jsonb)
  INTO v_status_tr
  FROM (
    SELECT jsonb_build_object('from', e.status, 'to', i.status, 'n', count(*)) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    GROUP BY e.status, i.status
    ORDER BY count(*) DESC
    LIMIT 40
  ) s;

  -- Sample status changes
  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_stat
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', e.status, 'new', i.status) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  -- Sample detachment moves (resolve names)
  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_det
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'old', od.name, 'new', nd.name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    LEFT JOIN public.detachments od ON od.id = e.detachment_id
    LEFT JOIN public.detachments nd ON nd.id = i.detachment_id
    WHERE i.detachment_id IS NOT NULL
      AND e.detachment_id IS NOT NULL
      AND i.detachment_id <> e.detachment_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  -- Suppressed guard_code rewrites: name-matched rows where the sheet carries a
  -- DIFFERENT, unclaimed code. Per invariant #16 we keep the DB code (canonical)
  -- and do NOT promote; surfaced here so they can be promoted by hand if real.
  SELECT count(*) INTO v_code_supp
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
    AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_code
  FROM (
    SELECT jsonb_build_object('db_code', e.guard_code, 'sheet_code', i.guard_code,
                              'name', e.full_name) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    WHERE i.match_via = 'name' AND i.guard_code IS NOT NULL
      AND e.guard_code IS NOT NULL AND i.guard_code <> e.guard_code
    ORDER BY e.guard_code
    LIMIT 200
  ) s;

  IF p_apply THEN
    -- Apply: direct match (sheet wins on every imported field; addresses untouched)
    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      detachment_id           = COALESCE(i.detachment_id, e.detachment_id),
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
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      detachment_id           = COALESCE(i.detachment_id, e.detachment_id),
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

    -- Apply: name match. Per CLAUDE.md invariant #16 we do NOT promote the sheet's
    -- guard_code here: a pure name match carries no lineage proving the sheet code
    -- is newer (the prev_code path would; it is empty this run), and guard_code is
    -- the identity key biometrics / DTR / movements reconcile against. Keep the DB
    -- code (canonical); suppressed rewrites are reported (v_code_supp) for manual
    -- promotion if they truly are reapplies.
    UPDATE public.employees e SET
      status                  = COALESCE(i.status, e.status),
      birth_date              = COALESCE(i.birth_date, e.birth_date),
      height_feet             = COALESCE(i.height_feet, e.height_feet),
      height_inches           = COALESCE(i.height_inches, e.height_inches),
      gender                  = COALESCE(i.gender, e.gender),
      civil_status            = COALESCE(i.civil_status, e.civil_status),
      religion                = COALESCE(i.religion, e.religion),
      educational_attainment  = COALESCE(i.educational_attainment, e.educational_attainment),
      contact_number          = COALESCE(i.contact_number, e.contact_number),
      email                   = COALESCE(i.email, e.email),
      sss_number              = COALESCE(i.sss_number, e.sss_number),
      bir_tin                 = COALESCE(i.bir_tin, e.bir_tin),
      philhealth_prn          = COALESCE(i.philhealth_prn, e.philhealth_prn),
      atm_number              = COALESCE(i.atm_number, e.atm_number),
      with_atm                = e.with_atm OR (i.atm_number IS NOT NULL),
      net_worth               = COALESCE(i.net_worth, e.net_worth),
      start_date              = COALESCE(i.date_hired, e.start_date),
      detachment_id           = COALESCE(i.detachment_id, e.detachment_id),
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

    -- Insert new (unmatched rows with at least a name or code)
    INSERT INTO public.employees (
      employee_type, guard_code, full_name, status,
      birth_date, height_feet, height_inches, gender, civil_status, religion,
      educational_attainment, contact_number, email,
      street, city, detachment_id,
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
      i.street, i.city, i.detachment_id,
      i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
      i.date_hired,
      COALESCE(i.prev_codes, '{}'::text[])
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

    SELECT jsonb_build_object(
      'total_guards',    COUNT(*) FILTER (WHERE employee_type='guard'),
      'with_atm',        COUNT(*) FILTER (WHERE employee_type='guard' AND atm_number IS NOT NULL),
      'with_prev_codes', COUNT(*) FILTER (WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0),
      'with_sss',        COUNT(*) FILTER (WHERE employee_type='guard' AND sss_number IS NOT NULL),
      'with_gender',     COUNT(*) FILTER (WHERE employee_type='guard' AND gender IS NOT NULL),
      'with_detachment', COUNT(*) FILTER (WHERE employee_type='guard' AND detachment_id IS NOT NULL)
    )
    INTO v_post
    FROM public.employees;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'match', jsonb_build_object(
      'direct', v_direct, 'prev_code', v_prev, 'name', v_name, 'inserted', v_inserted
    ),
    'changes', v_changes,
    'status_transitions', v_status_tr,
    'name_code_suppressed', v_code_supp,
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det, 'code_suppressed', v_samp_code),
    'post', v_post
  );
END;
$$;

-- Lock down to service_role ONLY. NOTE: REVOKE FROM PUBLIC is not enough on this
-- Supabase project — ALTER DEFAULT PRIVILEGES grants EXECUTE explicitly to anon +
-- authenticated on every new function, so a SECURITY DEFINER mass-mutation RPC
-- stays callable via /rest/v1/rpc/ until those explicit grants are revoked too.
REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) TO service_role;
