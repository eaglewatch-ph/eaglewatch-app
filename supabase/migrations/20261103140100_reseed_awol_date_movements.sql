-- 20261103140100_reseed_awol_date_movements.sql
--
-- The weekly roster import dates the AWOL movements it files by the sheet's AWOL Date, when that
-- date is trustworthy, instead of the import run day (PR 1 of docs/brainstorms/2026-10-30-stats-import-days-design.md;
-- folded into PR 1 by the owner 2026-10-30).
--
-- WHY. Since 20260812153000 the import files a guard_movement_reports row for every guard it moves ONTO one of the
-- 13 out-statuses, with effective_date = the PHT run date ("the sheet carries no dates"). That is true for leaves and
-- suspensions, but HR fills the sheet's AWOL Date for the active-AWOL guards (about 21 per export), so for
-- awol_unverified / awol_confirmed / awol_notice_sent the import knew the real day and threw it away: the statistics
-- counted the AWOL on a Wednesday the guard did not go AWOL on. A movement dated by the AWOL Date counts exactly on
-- that date.
--
-- THE TRUST RULE (public._reseed_trusted_awol_date, the one place it lives). The sheet date is used only when ALL hold,
-- otherwise the movement keeps today's behaviour (effective_date = run date, today's notes wording):
--   1. it is not NULL;
--   2. it is not after the run date (no future-dated AWOL);
--   3. it is not more than 90 days before the run date (an older date is a stale sheet cell, not this week's news);
--   4. it is not before the guard's latest recorded status change (employees_status_audit, PHT date): the guard has
--      held the old status since then, so they cannot have gone AWOL earlier;
--   5. it is not before the guard's current employment start (the later of the post-run employees.start_date and the
--      start of the open employment episode).
-- Same-day dates are accepted at every bound (>= / <=).
--
-- WHAT CHANGES, and nothing else (the function body is 20260812153000 verbatim — live prosrc md5
-- a90c7c33282d3f45976ea6e0137e6ad8 verified 2026-10-30 — plus):
--   * _movement_targets gains eff_date / dated, decided once BEFORE the apply UPDATEs (the apply writes a status-audit row
--     at now(), which would otherwise make every date look earlier than the "last status change"). The decision is made
--     for matched guards and for insert-branch guards (no status history; start = the sheet hire date).
--   * the same-day duplicate check and the dry-run would_file / skipped_duplicate counts use that chosen date, so a dry run,
--     the apply and an immediate re-run agree (a re-run files nothing: the status is no longer a change).
--   * dated movements end their notes "; effective date = sheet AWOL Date"; the "Auto-filed by roster reseed" prefix and
--     status sentence are unchanged (the import-provenance trigger of 20261103140000 keys on the prefix).
--   * the returned movements block gains would_awol_date (dry run, prospective) and awol_dated (apply, rows filed with a
--     sheet date); samples.movements show each row's effective_date and whether it was sheet-dated.
--   * non-AWOL out-statuses (leaves, suspension, under investigation) never take the sheet date.
--
-- Unchanged on purpose: SECURITY DEFINER, both SET clauses, owner, and the ACL (re-asserted below).
-- Consumers of effective_date for these movement types are all display / reporting / statistics reads; no notification,
-- escalation, notice deadline or other write is keyed on it (the AWOL notice pipeline, the overdue view and the awol-unverified
-- sweep key on created_at, status, or leave movements only).

CREATE OR REPLACE FUNCTION public._reseed_trusted_awol_date(
  p_awol_date          date,
  p_run_date           date,
  p_last_status_change date,
  p_employment_start   date
)
RETURNS date
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$
  SELECT CASE
    WHEN p_awol_date IS NULL THEN NULL
    WHEN p_awol_date > p_run_date THEN NULL
    WHEN p_awol_date < p_run_date - 90 THEN NULL
    WHEN p_last_status_change IS NOT NULL AND p_awol_date < p_last_status_change THEN NULL
    WHEN p_employment_start IS NOT NULL AND p_awol_date < p_employment_start THEN NULL
    ELSE p_awol_date
  END
$$;

COMMENT ON FUNCTION public._reseed_trusted_awol_date(date, date, date, date) IS
  'The roster reseed''s AWOL Date trust rule: returns p_awol_date when it is not NULL, not after p_run_date, not more than 90 days before it, not before the guard''s latest status change (PHT date, NULL = none recorded) and not before the guard''s employment start (NULL = unknown); otherwise NULL (the caller keeps the run date). Pure; used only by _reseed_employees_run.';

REVOKE ALL ON FUNCTION public._reseed_trusted_awol_date(date, date, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_trusted_awol_date(date, date, date, date) TO service_role;

CREATE OR REPLACE FUNCTION public._reseed_employees_run(payload jsonb, p_apply boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
 SET statement_timeout TO '600s'
AS $function$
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
  v_samp_exit jsonb := '[]'::jsonb;
  v_exit_ins  int := 0;
  v_post      jsonb := null;
  v_terminal  text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  -- prior-code marker bookkeeping (see header)
  v_marker_ins int := 0;
  v_resyncs    int := 0;
  v_lost       int := 0;
  -- movement filing (2026-08-12 root-cause fix — see header)
  v_system_actor uuid   := '00000000-0000-0000-0000-0000000005a5';
  v_run_date     date   := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_out_statuses text[] := ARRAY[
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_educational_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave','on_training_leave',
    'suspended','under_investigation','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_would   int   := 0;
  v_mv_filed   int   := 0;
  v_mv_no_det  int   := 0;
  v_mv_dup     int   := 0;
  v_samp_mv    jsonb := '[]'::jsonb;
  -- AWOL-date dating (20261103140100): the AWOL out-statuses whose movement may be dated by the
  -- sheet's AWOL Date, and the counters for how many were (would be) filed that way.
  v_awol_statuses text[] := ARRAY['awol_unverified','awol_confirmed','awol_notice_sent'];
  v_mv_awol_would int := 0;
  v_mv_awol_dated int := 0;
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
    match_via           text,
    -- The employee's previous_guard_codes as they stood BEFORE this run, the
    -- code the prev_code branch is about to rename away, and (apply only) the
    -- id of the employee this row INSERTed. All three feed the marker set.
    prev_before          text[] NOT NULL DEFAULT '{}',
    superseded_code      text,
    inserted_employee_id uuid
  ) ON COMMIT DROP;

  -- One row per (employee, code) that must end this run visible in the array.
  CREATE TEMP TABLE _prior_code_desired (
    employee_id uuid,
    row_id      int,
    code        text
  ) ON COMMIT DROP;

  -- One row per guard whose sheet status moves them ONTO an out-guard status
  -- (movement filing, see header). Populated BEFORE the apply UPDATEs so
  -- old_status/old_det are the real pre-run values.
  CREATE TEMP TABLE _movement_targets (
    employee_id uuid PRIMARY KEY,
    new_status  text NOT NULL,
    old_status  text,
    old_det     uuid,
    new_det     uuid,
    -- the movement's effective_date: the sheet's AWOL Date when it is trustworthy
    -- (dated = true, AWOL out-statuses only), else the run date. Decided ONCE here, before the
    -- apply UPDATEs, so dry run, apply and the same-day duplicate check all use the same date.
    eff_date    date NOT NULL,
    dated       boolean NOT NULL DEFAULT false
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

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.email = i.email
        AND (i.matched_employee_id IS NULL OR e.id <> i.matched_employee_id)
    );

  UPDATE _roster_in i SET email = NULL
  WHERE i.email IS NOT NULL
    AND i.row_id > (
      SELECT MIN(i2.row_id) FROM _roster_in i2 WHERE i2.email = i.email
    );

  -- ── prior-code markers: snapshot ──────────────────────────────────────────
  -- Must run BEFORE the apply block, which mutates both of the things captured
  -- here (previous_guard_codes on every branch, guard_code on prev_code).
  UPDATE _roster_in i SET
    prev_before     = COALESCE(e.previous_guard_codes, '{}'),
    superseded_code = CASE WHEN i.match_via = 'prev_code'
                            AND e.guard_code IS NOT NULL
                            AND e.guard_code <> i.guard_code
                           THEN e.guard_code END
  FROM public.employees e
  WHERE e.id = i.matched_employee_id;

  -- Desired set, matched rows: pre-run array ∪ sheet prev_codes ∪ the
  -- superseded code, minus the code the employee will END the run with, minus
  -- codes that already have a backing closed episode (same guard as
  -- 20260728010600). Note the final-code test mirrors the apply UPDATEs: the
  -- prev_code branch ends on i.guard_code, every other branch keeps e.guard_code
  -- (name-matched rows deliberately do NOT adopt the sheet code — invariant #16).
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT i.matched_employee_id, i.row_id, c.code
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  CROSS JOIN LATERAL unnest(
    i.prev_before
    || COALESCE(i.prev_codes, '{}'::text[])
    || CASE WHEN i.superseded_code IS NOT NULL THEN ARRAY[i.superseded_code] ELSE '{}'::text[] END
  ) AS c(code)
  WHERE c.code IS NOT NULL AND c.code <> ''
    AND c.code <> CASE WHEN i.match_via = 'prev_code' THEN i.guard_code
                       ELSE COALESCE(e.guard_code, '') END
    AND NOT EXISTS (
      SELECT 1 FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = i.matched_employee_id
        AND ep.guard_code = c.code
        AND ep.exit_reason IS NOT NULL);

  -- Desired set, rows about to be INSERTed: the employee id is unknown until
  -- apply (resolved below), and a brand-new employee has no closed episodes, so
  -- every non-empty prev_code needs a marker. Without one, _episode_open_on_insert
  -- wipes the array inside the INSERT itself.
  INSERT INTO _prior_code_desired (employee_id, row_id, code)
  SELECT DISTINCT NULL::uuid, i.row_id, c.code
  FROM _roster_in i
  CROSS JOIN LATERAL unnest(COALESCE(i.prev_codes, '{}'::text[])) AS c(code)
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND c.code IS NOT NULL AND c.code <> ''
    AND c.code IS DISTINCT FROM i.guard_code;

  -- Prospective count; replaced with the real ROW_COUNT on apply.
  SELECT count(*) INTO v_marker_ins
  FROM (
    SELECT DISTINCT COALESCE(employee_id::text, 'row:' || row_id) AS k, code
    FROM _prior_code_desired
  ) m;

  SELECT
    COUNT(*) FILTER (WHERE match_via = 'direct'),
    COUNT(*) FILTER (WHERE match_via = 'prev_code'),
    COUNT(*) FILTER (WHERE match_via = 'name'),
    COUNT(*) FILTER (WHERE matched_employee_id IS NULL
                     AND (guard_code IS NOT NULL OR name IS NOT NULL))
  INTO v_direct, v_prev, v_name, v_inserted
  FROM _roster_in;

  SELECT jsonb_build_object(
    'matched',          count(*),
    'status',           count(*) FILTER (WHERE i.status IS NOT NULL AND i.status IS DISTINCT FROM e.status),
    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),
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
    'end_date',         count(*) FILTER (WHERE (CASE
                                             WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                             THEN COALESCE(public._reseed_exit_date(
                                                    COALESCE(i.status, e.status),
                                                    COALESCE(i.date_hired, e.start_date),
                                                    i.date_resigned, i.date_dismissed,
                                                    i.date_backed_out, i.awol_date), e.end_date)
                                             ELSE NULL END) IS DISTINCT FROM e.end_date),
    'height',           count(*) FILTER (WHERE (i.height_feet IS NOT NULL AND i.height_feet IS DISTINCT FROM e.height_feet)
                                            OR (i.height_inches IS NOT NULL AND i.height_inches IS DISTINCT FROM e.height_inches))
  )
  INTO v_changes
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id;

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

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_samp_exit
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'status', COALESCE(i.status, e.status),
                              'old', e.end_date, 'new', x.d,
                              'days_off', CASE WHEN e.end_date IS NOT NULL
                                               THEN x.d - e.end_date END) AS t
    FROM _roster_in i
    JOIN public.employees e ON e.id = i.matched_employee_id
    CROSS JOIN LATERAL (
      SELECT public._reseed_exit_date(
               COALESCE(i.status, e.status),
               COALESCE(i.date_hired, e.start_date),
               i.date_resigned, i.date_dismissed, i.date_backed_out, i.awol_date) AS d
    ) x
    WHERE x.d IS NOT NULL AND x.d IS DISTINCT FROM e.end_date
    ORDER BY (CASE WHEN e.end_date IS NULL THEN 0 ELSE abs(x.d - e.end_date) END) DESC,
             e.guard_code
    LIMIT 25
  ) s;

  -- Movement filing targets: sheet moves a MATCHED guard onto one of the 13
  -- out-guard tracker statuses (IS DISTINCT FROM → real change only, so the
  -- pre-existing orphan stock is untouched). Runs in the report section, i.e.
  -- before IF p_apply, so e.status/e.detachment_id are pre-apply values —
  -- both for the prior_* snapshot and for the dry-run would_file count.
  -- AWOL out-statuses: the effective_date is the sheet's AWOL Date when
  -- _reseed_trusted_awol_date() accepts it. Its inputs are the PRE-apply snapshots: the PHT date of
  -- the guard's latest status change (employees_status_audit — the apply below writes a new row at
  -- now(), which would wrongly reject every date) and the guard's employment start (post-apply
  -- start_date, and the open episode, whichever is later).
  INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
  SELECT i.matched_employee_id, i.status, e.status, e.detachment_id,
         COALESCE(i.detachment_id, e.detachment_id),
         COALESCE(x.d, v_run_date), x.d IS NOT NULL
  FROM _roster_in i
  JOIN public.employees e ON e.id = i.matched_employee_id
  LEFT JOIN LATERAL (
    SELECT public._reseed_trusted_awol_date(
             i.awol_date, v_run_date,
             (SELECT (max(a.changed_at) AT TIME ZONE 'Asia/Manila')::date
                FROM public.employees_status_audit a WHERE a.employee_id = e.id),
             GREATEST(COALESCE(i.date_hired, e.start_date),
                      (SELECT max(ep.start_date) FROM public.employee_employment_episodes ep
                        WHERE ep.employee_id = e.id AND ep.end_date IS NULL
                          AND ep.source <> 'legacy_array'))) AS d
    WHERE i.status = ANY(v_awol_statuses)
  ) x ON true
  WHERE i.status IS NOT NULL
    AND i.status IS DISTINCT FROM e.status
    AND i.status = ANY(v_out_statuses)
  ON CONFLICT (employee_id) DO NOTHING;

  SELECT
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL),
    count(*) FILTER (WHERE t.new_det IS NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NOT NULL),
    count(*) FILTER (WHERE t.new_det IS NOT NULL AND d.id IS NULL AND t.dated)
  INTO v_mv_would, v_mv_no_det, v_mv_dup, v_mv_awol_would
  FROM _movement_targets t
  LEFT JOIN LATERAL (
    SELECT r.id FROM public.guard_movement_reports r
    WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
      AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
    LIMIT 1
  ) d ON true;

  SELECT COALESCE(jsonb_agg(x), '[]'::jsonb) INTO v_samp_mv
  FROM (
    SELECT jsonb_build_object('guard_code', e.guard_code, 'name', e.full_name,
                              'type', t.new_status, 'from', t.old_status,
                              'effective_date', t.eff_date, 'dated', t.dated) AS x
    FROM _movement_targets t
    JOIN public.employees e ON e.id = t.employee_id
    ORDER BY e.guard_code
    LIMIT 12
  ) s;

  SELECT count(*) INTO v_exit_ins
  FROM _roster_in i
  WHERE i.matched_employee_id IS NULL
    AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
    AND public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                                 i.date_resigned, i.date_dismissed,
                                 i.date_backed_out, i.awol_date) IS NOT NULL;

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
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'direct';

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
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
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
      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,
      detachment_id           = CASE WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                     THEN e.detachment_id
                                     ELSE COALESCE(i.detachment_id, e.detachment_id) END,
      previous_guard_codes    = (
        SELECT COALESCE(array_agg(DISTINCT c ORDER BY c DESC), '{}')
        FROM unnest(COALESCE(e.previous_guard_codes, '{}'::text[]) || COALESCE(i.prev_codes, '{}'::text[])) c
        WHERE c IS NOT NULL AND c <> '' AND c <> COALESCE(e.guard_code, '')
      )
    FROM _roster_in i
    WHERE i.matched_employee_id = e.id AND i.match_via = 'name';

    INSERT INTO public.employees (
      employee_type, guard_code, full_name, status,
      birth_date, height_feet, height_inches, gender, civil_status, religion,
      educational_attainment, contact_number, email,
      street, city, detachment_id,
      sss_number, bir_tin, philhealth_prn, atm_number, with_atm, net_worth,
      start_date, end_date, previous_guard_codes
    )
    SELECT
      'guard', i.guard_code, i.name, COALESCE(i.status, 'for_interview'),
      i.birth_date, i.height_feet, i.height_inches, i.gender, i.civil_status, i.religion,
      i.educational_attainment, i.contact_number, i.email,
      i.street, i.city, i.detachment_id,
      i.sss_number, i.bir_tin, i.philhealth_prn, i.atm_number, (i.atm_number IS NOT NULL), i.net_worth,
      i.date_hired,
      public._reseed_exit_date(COALESCE(i.status, 'for_interview'), i.date_hired,
                               i.date_resigned, i.date_dismissed,
                               i.date_backed_out, i.awol_date),
      COALESCE(i.prev_codes, '{}'::text[])
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL);

    UPDATE public.employees e
    SET detachment_id = NULL
    FROM _roster_in i
    WHERE i.matched_employee_id IS NULL
      AND (i.guard_code IS NOT NULL OR i.name IS NOT NULL)
      AND e.status = ANY(v_terminal)
      AND e.detachment_id IS NOT NULL
      AND ((i.guard_code IS NOT NULL AND e.guard_code = i.guard_code)
           OR (i.guard_code IS NULL AND i.name IS NOT NULL
               AND lower(trim(e.full_name)) = lower(trim(i.name))));

    -- ── prior-code markers: mint ────────────────────────────────────────────
    -- Deliberately AFTER the terminal-detachment clear above, and writing to a
    -- SEPARATE column: that statement (and the INSERT before it) select rows by
    -- `matched_employee_id IS NULL`, so reusing matched_employee_id to hold the
    -- new ids would silently turn both into no-ops on a future edit.
    UPDATE _roster_in i SET inserted_employee_id = sub.eid
    FROM (
      SELECT DISTINCT ON (i2.row_id) i2.row_id, e.id AS eid
      FROM _roster_in i2
      JOIN public.employees e
        ON (i2.guard_code IS NOT NULL AND e.guard_code = i2.guard_code)
        OR (i2.guard_code IS NULL AND i2.name IS NOT NULL
            AND lower(trim(e.full_name)) = lower(trim(i2.name)))
      WHERE i2.matched_employee_id IS NULL
        AND (i2.guard_code IS NOT NULL OR i2.name IS NOT NULL)
      ORDER BY i2.row_id, e.created_at DESC
    ) sub
    WHERE i.row_id = sub.row_id;

    UPDATE _prior_code_desired d SET employee_id = i.inserted_employee_id
    FROM _roster_in i
    WHERE d.employee_id IS NULL
      AND d.row_id = i.row_id
      AND i.inserted_employee_id IS NOT NULL;

    -- Movement filing (root-cause fix, see header). Insert-branch guards —
    -- brand-new employees created this run with an out-guard status — join the
    -- target set now that their ids exist; prior_status NULL (no prior state).
    -- Same dating rule; a brand-new employee has no status history, and starts on the sheet's hire date.
    INSERT INTO _movement_targets (employee_id, new_status, old_status, old_det, new_det, eff_date, dated)
    SELECT i.inserted_employee_id, i.status, NULL, NULL, i.detachment_id,
           COALESCE(x.d, v_run_date), x.d IS NOT NULL
    FROM _roster_in i
    LEFT JOIN LATERAL (
      SELECT public._reseed_trusted_awol_date(i.awol_date, v_run_date, NULL, i.date_hired) AS d
      WHERE i.status = ANY(v_awol_statuses)
    ) x ON true
    WHERE i.inserted_employee_id IS NOT NULL
      AND i.matched_employee_id IS NULL
      AND i.status IS NOT NULL
      AND i.status = ANY(v_out_statuses)
    ON CONFLICT (employee_id) DO NOTHING;

    -- File the movements. Runs AFTER the employees UPDATE branches, so the
    -- status is already applied and applied_to_status = true is truthful.
    -- detachment_id is NOT NULL on guard_movement_reports → no-detachment
    -- targets are skipped (counted in skipped_no_detachment). Same-day rerun
    -- idempotency via the NOT EXISTS duplicate check; across days a rerun is
    -- naturally a no-op (status no longer distinct → never a target).
    -- expected_return stays NULL even for REQUIRES_END types: the sheet
    -- carries no dates and inventing one would be fabrication (see header).
    -- effective_date = t.eff_date (sheet AWOL Date when trusted, else the run date); the notes keep
    -- the "Auto-filed by roster reseed" prefix (the import-provenance trigger keys on it).
    -- Counted through RETURNING so awol_dated is exactly the rows that went in.
    WITH ins AS (
      INSERT INTO public.guard_movement_reports (
        guard_id, movement_type, detachment_id, effective_date,
        submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
        prior_status, prior_detachment_id, notes
      )
      SELECT t.employee_id, t.new_status, t.new_det, t.eff_date,
             v_system_actor, 'acknowledged', v_system_actor, now(), true,
             t.old_status, t.old_det,
             'Auto-filed by roster reseed — sheet moved status '
               || COALESCE(t.old_status, '(new employee)') || ' → ' || t.new_status
               || CASE WHEN t.dated
                       THEN '; effective date = sheet AWOL Date'
                       ELSE '; sheet carries no dates, effective date = reseed run date' END
      FROM _movement_targets t
      WHERE t.new_det IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.guard_movement_reports r
          WHERE r.guard_id = t.employee_id AND r.movement_type = t.new_status
            AND r.effective_date = t.eff_date AND r.duplicate_of IS NULL
        )
      RETURNING guard_id
    )
    SELECT count(*), count(*) FILTER (WHERE d.dated)
      INTO v_mv_filed, v_mv_awol_dated
      FROM ins JOIN _movement_targets d ON d.employee_id = ins.guard_id;

    -- Same shape as the ~1,000 markers that already exist (spec §1.3): dateless,
    -- source 'legacy_array', exit_reason 'unknown_legacy'. The sync trigger fires
    -- on this INSERT and DERIVES the arrays — the markers are the fix, so the
    -- RPC's own array writes above are left exactly as they were.
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, end_date, exit_reason, source, notes)
    -- The NULL dates are cast explicitly: under SELECT DISTINCT an untyped NULL
    -- resolves to text before the INSERT can coerce it to date, and the
    -- statement fails. (20260728010600 got away with bare NULLs — no DISTINCT.)
    SELECT DISTINCT d.employee_id, d.code, NULL::date, NULL::date, 'unknown_legacy', 'legacy_array',
           'prior-code marker minted by _reseed_employees_run — the roster reseed '
           || 'put this code in employees.previous_guard_codes, which is DERIVED '
           || 'from episodes; with no marker the sync trigger recomputes it away'
      FROM _prior_code_desired d
     WHERE d.employee_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_employment_episodes ep
          WHERE ep.employee_id = d.employee_id
            AND ep.guard_code = d.code
            AND ep.exit_reason IS NOT NULL)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_marker_ins = ROW_COUNT;

    -- ── prior-code markers: reverse-direction resync ────────────────────────
    -- The other way the two can disagree: episodes carry a code the stored array
    -- does not. Harmless-looking, but the code is invisible to guard-code search
    -- and to sheet/vendor matching (invariant #16) until something happens to
    -- touch that employee's episodes. Normally zero rows — the IS DISTINCT FROM
    -- makes this a no-op — it exists so a run never LEAVES a row it touched
    -- drifted in either direction. Recomputing strictly from episodes is safe
    -- because every desired code was just given a marker; the assert below
    -- aborts the chunk if that were ever untrue.
    UPDATE public.employees e
       SET previous_guard_codes = d.derived
      FROM (
        SELECT t.eid,
               COALESCE((
                 SELECT array_agg(DISTINCT ep.guard_code ORDER BY ep.guard_code DESC)
                 FROM public.employee_employment_episodes ep
                 WHERE ep.employee_id = t.eid
                   AND ep.guard_code IS NOT NULL
                   AND ep.exit_reason IS NOT NULL
                   AND ep.guard_code <> COALESCE(x.guard_code, '')
               ), '{}') AS derived
        FROM (
          SELECT DISTINCT COALESCE(i.matched_employee_id, i.inserted_employee_id) AS eid
          FROM _roster_in i
          WHERE COALESCE(i.matched_employee_id, i.inserted_employee_id) IS NOT NULL
        ) t
        JOIN public.employees x ON x.id = t.eid
      ) d
     WHERE e.id = d.eid
       AND COALESCE(e.previous_guard_codes, '{}') IS DISTINCT FROM d.derived;
    GET DIAGNOSTICS v_resyncs = ROW_COUNT;

    -- ── prior-code markers: DATA SAFETY assert ──────────────────────────────
    -- Every code this run meant to preserve must now be visible in the array.
    -- Self-relative — the desired set is built per-employee from that employee's
    -- own pre-run state — so pre-existing drift elsewhere cannot false-positive
    -- it. Raising aborts the whole chunk rather than letting codes disappear
    -- silently, which is exactly how this class hid for months.
    SELECT count(*) INTO v_lost
      FROM (SELECT DISTINCT employee_id, code FROM _prior_code_desired
             WHERE employee_id IS NOT NULL) d
      JOIN public.employees e ON e.id = d.employee_id
     WHERE d.code <> COALESCE(e.guard_code, '')
       AND NOT (d.code = ANY(COALESCE(e.previous_guard_codes, '{}')));
    IF v_lost <> 0 THEN
      RAISE EXCEPTION 'DATA SAFETY: % prior code(s) lost during reseed apply', v_lost;
    END IF;

    SELECT jsonb_build_object(
      'total_guards',    COUNT(*) FILTER (WHERE employee_type='guard'),
      'with_atm',        COUNT(*) FILTER (WHERE employee_type='guard' AND atm_number IS NOT NULL),
      'with_prev_codes', COUNT(*) FILTER (WHERE employee_type='guard' AND cardinality(previous_guard_codes) > 0),
      'with_sss',        COUNT(*) FILTER (WHERE employee_type='guard' AND sss_number IS NOT NULL),
      'with_gender',     COUNT(*) FILTER (WHERE employee_type='guard' AND gender IS NOT NULL),
      'with_detachment', COUNT(*) FILTER (WHERE employee_type='guard' AND detachment_id IS NOT NULL),
      'terminal_no_end_date', (
        SELECT COUNT(*) FROM public.employee_employment_episodes
        WHERE exit_reason IS NOT NULL AND end_date IS NULL
          AND source <> 'legacy_array'),
      -- Global drift, both directions. Both read 0 today; either going non-zero
      -- means a path is still writing the array without a marker (or writing the
      -- array behind the trigger's back). Same predicates as v_prior_code_orphans.
      'prior_code_orphans', (
        SELECT COUNT(*) FROM public.employees e2
        CROSS JOIN LATERAL unnest(COALESCE(e2.previous_guard_codes, '{}')) AS c(code)
        WHERE c.code IS NOT NULL AND c.code <> ''
          AND c.code <> COALESCE(e2.guard_code, '')
          AND NOT EXISTS (
            SELECT 1 FROM public.employee_employment_episodes ep
            WHERE ep.employee_id = e2.id AND ep.guard_code = c.code
              AND ep.exit_reason IS NOT NULL)),
      'prior_code_underived', (
        SELECT COUNT(*) FROM (
          SELECT DISTINCT ep.employee_id, ep.guard_code
          FROM public.employee_employment_episodes ep
          JOIN public.employees e3 ON e3.id = ep.employee_id
          WHERE ep.guard_code IS NOT NULL AND ep.exit_reason IS NOT NULL
            AND ep.guard_code <> COALESCE(e3.guard_code, '')
            AND NOT (ep.guard_code = ANY(COALESCE(e3.previous_guard_codes, '{}')))) z)
    )
    INTO v_post
    FROM public.employees;
  END IF;

  RETURN jsonb_build_object(
    'applied', p_apply,
    'match', jsonb_build_object('direct', v_direct, 'prev_code', v_prev, 'name', v_name, 'inserted', v_inserted),
    'changes', v_changes,
    'exit_date_on_insert', v_exit_ins,
    'status_transitions', v_status_tr,
    'name_code_suppressed', v_code_supp,
    -- Prospective on dry-run, actual on apply. Additive keys — existing runner
    -- and report scripts read the result with .get() and are unaffected.
    'prior_code_markers', v_marker_ins,
    'prior_code_resyncs', v_resyncs,
    -- movements block: would_file is prospective (matched rows, computed pre-
    -- apply); filed is the actual apply-path row count (includes insert-branch
    -- guards). Additive keys — runners read with .get().
    'movements', jsonb_build_object(
      'would_file', v_mv_would,
      'filed', v_mv_filed,
      'would_awol_date', v_mv_awol_would,
      'awol_dated', v_mv_awol_dated,
      'skipped_no_detachment', v_mv_no_det,
      'skipped_duplicate', v_mv_dup),
    'samples', jsonb_build_object('status', v_samp_stat, 'detachment', v_samp_det,
                                  'code_suppressed', v_samp_code, 'exit_date', v_samp_exit,
                                  'movements', v_samp_mv),
    'post', v_post
  );
END;
$function$;

-- Re-assert the exact ACL ({postgres=X/postgres,service_role=X/postgres}): service_role only.
REVOKE EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) TO service_role;
