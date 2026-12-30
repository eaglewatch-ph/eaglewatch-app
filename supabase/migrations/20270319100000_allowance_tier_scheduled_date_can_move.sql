-- 20270319100000_allowance_tier_scheduled_date_can_move.sql
-- A version set to start later could only be replaced from that date or after, so a too-late date could not be corrected.
-- A save now means "from p_effective_from on, these are the tiers": the floor is the start of the version in use today (none
-- in use: the latest end of a finished version), and every version reaching past the new date ends there (one scheduled on or
-- after it becomes empty). Rows are never deleted, and only effective_to changes. Everything else is as in 20270131183150.

-- admin-tier-ok: save_allowance_tier_version — the admin tier is checked through has_admin_tier_role(); the super_admin / department_manager literals mirror canEditSettings, they are not the tier test.
CREATE OR REPLACE FUNCTION public.save_allowance_tier_version(p_effective_from date, p_rows jsonb, p_expected_version int)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_version int;
  v_open_from date;
  v_open_version int;
  v_last_to date;
  v_today date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_in_force_from date;
BEGIN
  -- the SQL twin of canEditSettings: an active admin-tier profile that is a Super Admin or a Department Manager
  IF auth.uid() IS NULL OR NOT coalesce((
    SELECT p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND p.roles && ARRAY['super_admin', 'department_manager']::text[]
      FROM public.profiles p
     WHERE p.id = (SELECT auth.uid())
  ), false) THEN
    RAISE EXCEPTION 'Only a Super Admin or Department Manager can save the allowance tiers.' USING ERRCODE = '42501';
  END IF;

  -- 'infinity' is a valid date to Postgres; as an open version's start it would refuse every later finite date
  IF p_effective_from IS NULL OR NOT isfinite(p_effective_from) THEN
    RAISE EXCEPTION 'Choose the date the new tiers start.' USING ERRCODE = '22023';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'At least one tier is required.' USING ERRCODE = '22023';
  END IF;

  -- a missing, null or non-number field (a blank box must never become 0)
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) AS e(r)
     WHERE jsonb_typeof(e.r -> 'threshold') IS DISTINCT FROM 'number'
        OR jsonb_typeof(e.r -> 'amount') IS DISTINCT FROM 'number'
        OR jsonb_typeof(e.r -> 'per_guard_addl') IS DISTINCT FROM 'number'
  ) THEN
    RAISE EXCEPTION 'Every tier needs a number for guards, amount and per-guard amount.' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) AS e(r)
     WHERE (e.r ->> 'threshold')::numeric < 0
        OR (e.r ->> 'amount')::numeric < 0
        OR (e.r ->> 'per_guard_addl')::numeric < 0
        OR (e.r ->> 'threshold')::numeric <> trunc((e.r ->> 'threshold')::numeric)
  ) THEN
    RAISE EXCEPTION 'Tier numbers cannot be negative, and the guard count must be a whole number.' USING ERRCODE = '22023';
  END IF;

  IF (SELECT count(*) <> count(DISTINCT (e.r ->> 'threshold')::numeric) FROM jsonb_array_elements(p_rows) AS e(r)) THEN
    RAISE EXCEPTION 'Two tiers have the same guard count.' USING ERRCODE = '22023';
  END IF;

  -- two saves cannot race on the version number or on the open version (plain reads are not blocked)
  LOCK TABLE public.allowance_tiers IN SHARE ROW EXCLUSIVE MODE;

  -- the page was opened on version p_expected_version (NULL = none was open); another save since then makes this one stale
  SELECT max(t.effective_from), max(t.version) INTO v_open_from, v_open_version FROM public.allowance_tiers t WHERE t.effective_to IS NULL;
  IF p_expected_version IS DISTINCT FROM v_open_version THEN
    RAISE EXCEPTION 'The tier schedule was changed since this page was opened. Reload the page and try again.' USING ERRCODE = '22023';
  END IF;
  -- the floor is the version in use today, not the open one: an open version that has not started can be moved earlier.
  -- None in use = v_in_force_from stays NULL; the finished versions are then the floor (below).
  SELECT max(t.effective_from) INTO v_in_force_from
    FROM public.allowance_tiers t
   WHERE t.effective_from <= v_today AND (t.effective_to IS NULL OR t.effective_to > v_today);
  IF v_open_from IS NOT NULL AND p_effective_from < v_in_force_from THEN
    RAISE EXCEPTION 'The start date is before the current tiers start.' USING ERRCODE = '22023';
  END IF;
  -- none in use: a finished version keeps its dates, so the floor is the latest end of one (empty ones were never used).
  -- Only versions set to start later = no floor.
  IF v_in_force_from IS NULL AND p_effective_from < (
    SELECT max(t.effective_to) FROM public.allowance_tiers t WHERE t.effective_to <= v_today AND t.effective_to > t.effective_from
  ) THEN
    RAISE EXCEPTION 'The start date is before the previous tiers end.' USING ERRCODE = '22023';
  END IF;
  -- no open version (a half-written older save): the new start must not overlap the last closed version
  IF v_open_from IS NULL THEN
    SELECT max(t.effective_to) INTO v_last_to FROM public.allowance_tiers t;
    IF v_last_to IS NOT NULL AND p_effective_from < v_last_to THEN
      RAISE EXCEPTION 'The start date is before the previous tiers end.' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT coalesce(max(t.version), 0) + 1 INTO v_version FROM public.allowance_tiers t;

  -- the new rows are the tiers from p_effective_from on: every version reaching past it ends there, and one set to start on or
  -- after it becomes empty (effective_to = effective_from, never used). Finished and empty versions are not touched.
  UPDATE public.allowance_tiers
     SET effective_to = greatest(effective_from, p_effective_from)
   WHERE effective_to IS NULL
      OR (effective_to > p_effective_from AND effective_to > effective_from);

  INSERT INTO public.allowance_tiers (version, effective_from, effective_to, threshold, amount, per_guard_addl, created_by)
  SELECT v_version, p_effective_from, NULL,
         (e.r ->> 'threshold')::numeric::int,
         (e.r ->> 'amount')::numeric,
         (e.r ->> 'per_guard_addl')::numeric,
         auth.uid()
    FROM jsonb_array_elements(p_rows) AS e(r);

  RETURN v_version;
END;
$fn$;

COMMENT ON FUNCTION public.save_allowance_tier_version(date, jsonb, int) IS
  'Inserts p_rows ([{threshold, amount, per_guard_addl}]) as the next allowance tier version from p_effective_from on, atomically: every version reaching past that date ends there (one scheduled on or after it is left empty). The date cannot be before the start of the version in use today or, when none is in use, before the latest end of a finished version. p_expected_version is the open version the caller loaded (NULL = none); a different open version refuses the save (a stale editor). Super Admin / Department Manager only (the only write path of allowance_tiers); refuses bad input with 22023.';

REVOKE ALL ON FUNCTION public.save_allowance_tier_version(date, jsonb, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_allowance_tier_version(date, jsonb, int) TO authenticated;
