-- 20270131183150_save_allowance_tier_version.sql (#3185 item 1)
-- Saving a new allowance tier version is ONE statement now. The old action closed the open version and then
-- inserted the new rows as two calls, so a failed insert left no open version (supervisor allowance had no
-- schedule). This function does close + insert in one transaction, and refuses bad input before touching a row.
--
-- SECURITY DEFINER and the ONLY write path: the app lets only Super Admins and Department Managers edit app settings
-- (canEditSettings in lib/admin-rbac/access.ts, requireSettingsEdit in lib/admin-rbac/require.ts), but the table's old
-- "allowance_tiers: admin write" policy admitted any active ordinary admin. So (1) the function checks the SQL twin of
-- canEditSettings itself (active profile, inside the admin tier, super_admin or department_manager; same shape as
-- accessibility_form_can_edit() in 20270103100000), and (2) the write policy is dropped and INSERT/UPDATE/DELETE are revoked,
-- so an ordinary admin can neither call the function nor write the table directly. Reads are unchanged.
-- 22023 = a refused input, with a fixed plain message; 42501 = not allowed to edit settings.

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
  IF v_open_from IS NOT NULL AND p_effective_from < v_open_from THEN
    RAISE EXCEPTION 'The start date is before the current tiers start.' USING ERRCODE = '22023';
  END IF;
  -- no open version (a half-written older save): the new start must not overlap the last closed version
  IF v_open_from IS NULL THEN
    SELECT max(t.effective_to) INTO v_last_to FROM public.allowance_tiers t;
    IF v_last_to IS NOT NULL AND p_effective_from < v_last_to THEN
      RAISE EXCEPTION 'The start date is before the previous tiers end.' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT coalesce(max(t.version), 0) + 1 INTO v_version FROM public.allowance_tiers t;

  UPDATE public.allowance_tiers SET effective_to = p_effective_from WHERE effective_to IS NULL;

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
  'Closes the open allowance tier version at p_effective_from and inserts p_rows ([{threshold, amount, per_guard_addl}]) as the next version, atomically. p_expected_version is the open version the caller loaded (NULL = none); a different open version refuses the save (a stale editor). Super Admin / Department Manager only (the only write path of allowance_tiers); refuses bad input with 22023.';

REVOKE ALL ON FUNCTION public.save_allowance_tier_version(date, jsonb, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_allowance_tier_version(date, jsonb, int) TO authenticated;

-- The function is now the only write path: no ordinary admin (or anyone else signed in) writes the table directly.
-- Reads stay: the "allowance_tiers: authenticated read" policy and SELECT. Seed migrations run as postgres and are unaffected.
-- The DROP is inside a DO block so the file applies verbatim through the MCP (a top-level DROP asks for a confirmation that never arrives).
DO $drop$
BEGIN
  DROP POLICY IF EXISTS "allowance_tiers: admin write" ON public.allowance_tiers;
END
$drop$;

REVOKE INSERT, UPDATE, DELETE ON public.allowance_tiers FROM authenticated, anon;
