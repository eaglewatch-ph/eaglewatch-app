-- Three prerequisites for closing the home-address / contact / birth-date tier
-- of public.employees. Each one is a place the column grant would break
-- something the static guard cannot see, because none of them is a TypeScript
-- read: a trigger body, an RPC's RETURNS clause, and a view's own expressions.
--
-- This file changes NO privileges on employees itself. That is the next
-- migration; this one only makes it safe to run.
--
-- replay-ok: the only uuid literal here is the all-zeros SENTINEL inside
-- check_employee_email_uniqueness, restated verbatim from the live function —
-- it is a never-matching default for NEW.id on INSERT, not a production row
-- id, and nothing in this file reads or asserts any row. Every arm of the DO
-- block below checks a CATALOG fact (prosecdef, proconfig, prorettype, the
-- trigger attachment, four privilege bits) that this same migration has just
-- made true, so it holds identically on a replayed-from-zero database.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. check_employee_email_uniqueness -> SECURITY DEFINER
-- ---------------------------------------------------------------------------
-- It is a SECURITY INVOKER trigger on every employees INSERT and UPDATE, and
-- its body runs `SELECT id, full_name FROM employees WHERE lower(trim(email))
-- = e`. Close `email` to `authenticated` and that SELECT returns 42501 — so
-- closing the column breaks employee WRITES, not reads. No amount of re-routing
-- read sites fixes it: the failure is inside the trigger, and every signed-in
-- write path fires it.
--
-- DEFINER is the right shape rather than a workaround. The function takes no
-- arguments and returns `trigger`, so PostgREST will not expose it and it can
-- only ever run as a trigger. It reads two columns to answer one yes/no
-- question and returns neither — the RAISE names the conflicting employee,
-- which is the same information the caller was about to write. handle_new_user
-- is the existing precedent in this schema: a DEFINER trigger reading
-- email/emails with EXECUTE held by authenticated.
--
-- 🚨 The body is restated in full because CREATE OR REPLACE FUNCTION replaces
-- the WHOLE proconfig array — omitting the SET here would silently drop the
-- search_path pin, and a DEFINER function with an unpinned search_path is the
-- exact escalation shape the 2026-09-07 advisor sweep hardened against.
CREATE OR REPLACE FUNCTION public.check_employee_email_uniqueness()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  new_emails text[];
  old_emails text[];
  e text;
  conflict_id uuid;
  conflict_name text;
BEGIN
  new_emails := ARRAY(
    SELECT DISTINCT lower(trim(x))
    FROM unnest(
      ARRAY[NEW.email]::text[] || COALESCE(NEW.emails, ARRAY[]::text[])
    ) AS x
    WHERE x IS NOT NULL AND trim(x) <> ''
  );

  IF TG_OP = 'UPDATE' THEN
    old_emails := ARRAY(
      SELECT DISTINCT lower(trim(x))
      FROM unnest(
        ARRAY[OLD.email]::text[] || COALESCE(OLD.emails, ARRAY[]::text[])
      ) AS x
      WHERE x IS NOT NULL AND trim(x) <> ''
    );
  ELSE
    old_emails := ARRAY[]::text[];
  END IF;

  FOREACH e IN ARRAY new_emails LOOP
    IF e = ANY(old_emails) THEN
      CONTINUE;
    END IF;

    SELECT id, full_name INTO conflict_id, conflict_name
      FROM employees
      WHERE id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
        AND (
          lower(trim(email)) = e
          OR EXISTS (
            SELECT 1 FROM unnest(COALESCE(emails, ARRAY[]::text[])) AS x
            WHERE lower(trim(x)) = e
          )
        )
      LIMIT 1;

    IF conflict_id IS NOT NULL THEN
      RAISE EXCEPTION 'Email "%" is already on employee % (%)', e, conflict_name, conflict_id
        USING ERRCODE = 'unique_violation',
              HINT = 'Unlink it from the existing record before adding it here, or use a different email.';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 2. get_terminal_employees_by_last_detachment -> the granted columns only
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER, and its RETURNS clause names ten columns the grant closes:
-- contact_number, street, barangay, city, province, height_feet, height_inches,
-- birth_date, educational_attainment, remarks. Its one caller is the
-- Supervisors Portal roster (supervisors-portal/roster/page.tsx), which now
-- merges those fields in from a single service-role read covering the whole
-- roster — so the RPC only has to return what identifies the row.
--
-- 🚨 NOT converted to SECURITY DEFINER, which would have been the shorter fix.
-- `p_detachment_ids` is caller-supplied and the function does not check that the
-- caller supervises those detachments — today INVOKER + RLS is what stops a
-- guard calling it for somebody else's site. A definer version would hand any
-- signed-in account the contact numbers and HR remarks of every terminal
-- employee in the company. EXECUTE is revoked from `authenticated` for the same
-- reason: nothing calls it as the caller any more.
DROP FUNCTION IF EXISTS public.get_terminal_employees_by_last_detachment(uuid[]);
CREATE FUNCTION public.get_terminal_employees_by_last_detachment(p_detachment_ids uuid[])
RETURNS TABLE (
  id uuid, full_name text, guard_code text, "position" text, status text,
  employee_type text, awol_notice_sequence smallint, effective_detachment_id uuid
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public
AS $$
  SELECT e.id, e.full_name, e.guard_code, e."position", e.status,
         e.employee_type, e.awol_notice_sequence, lce.detachment_id
  FROM public.employees e
  JOIN LATERAL (
    SELECT ep.detachment_id
    FROM public.employee_employment_episodes ep
    WHERE ep.employee_id = e.id
      AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
    ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
    LIMIT 1
  ) lce ON true
  WHERE e.status IN ('dismissed','backout','resigned','awol_permanent','deceased')
    AND e.detachment_id IS NULL
    AND e.employee_type IN ('guard','supervisor','sa')
    AND lce.detachment_id = ANY(p_detachment_ids)
  ORDER BY e.full_name;
$$;

REVOKE ALL ON FUNCTION public.get_terminal_employees_by_last_detachment(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_terminal_employees_by_last_detachment(uuid[]) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. v_employee_profile_completeness -> service_role only
-- ---------------------------------------------------------------------------
-- A security_invoker view is permission-checked against its OWN expressions,
-- and this one computes `missing` from gender, contact_number and birth_date —
-- all three closed by the next migration. Its single consumer,
-- lib/dashboard/anomalies/rules/profile-completeness.ts, now reads it with the
-- service-role client behind the admin dashboard's requireAdmin().
--
-- The revoke is not cosmetic: without it the next migration's dark-relation arm
-- correctly raises on this view. And leaving it granted would be worse than
-- either, because that rule swallows its own read failure and renders
-- `unavailable: true` — the card would have looked like "no anomalies today".
REVOKE ALL ON public.v_employee_profile_completeness FROM authenticated;

DO $verify$
DECLARE
  problems text[] := '{}';
  n_ret    int;
BEGIN
  -- Accumulate every failure and raise once. Raising on the first arm costs one
  -- CI round-trip per defect and hides the rest (learned on #1073).
  IF NOT (SELECT prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = 'check_employee_email_uniqueness') THEN
    problems := problems || 'check_employee_email_uniqueness is not SECURITY DEFINER — closing email/emails will 42501 every signed-in employee write';
  END IF;

  -- The search_path pin must have survived the CREATE OR REPLACE.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'check_employee_email_uniqueness'
      AND p.proconfig @> ARRAY['search_path=public, extensions, pg_temp']
  ) THEN
    problems := problems || 'check_employee_email_uniqueness lost its search_path pin — CREATE OR REPLACE replaces the whole proconfig array';
  END IF;

  -- Still a trigger, so it stays unreachable through PostgREST.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'check_employee_email_uniqueness'
      AND p.prorettype = 'trigger'::regtype
  ) THEN
    problems := problems || 'check_employee_email_uniqueness no longer returns trigger — a DEFINER function that PostgREST can call is a different risk entirely';
  END IF;

  -- ...and still actually attached to employees. A DEFINER function nothing
  -- fires is not a uniqueness check.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = 'public.employees'::regclass AND NOT t.tgisinternal
      AND t.tgfoid = 'public.check_employee_email_uniqueness'::regproc
  ) THEN
    problems := problems || 'no trigger on public.employees fires check_employee_email_uniqueness any more';
  END IF;

  SELECT count(*) INTO n_ret
  FROM unnest(string_to_array(
    pg_get_function_result('public.get_terminal_employees_by_last_detachment(uuid[])'::regprocedure), ','));
  IF n_ret <> 8 THEN
    problems := problems || format('get_terminal_employees_by_last_detachment returns %s columns, expected 8 — the closed ten must be gone', n_ret);
  END IF;

  IF has_function_privilege('authenticated', 'public.get_terminal_employees_by_last_detachment(uuid[])', 'execute') THEN
    problems := problems || 'authenticated still holds EXECUTE on get_terminal_employees_by_last_detachment — REVOKE ... FROM authenticated does not clear the PUBLIC grant every function is born with';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.get_terminal_employees_by_last_detachment(uuid[])', 'execute') THEN
    problems := problems || 'service_role lost EXECUTE on get_terminal_employees_by_last_detachment — the roster''s Permanent Out Guards section is now empty';
  END IF;

  IF has_table_privilege('authenticated', 'public.v_employee_profile_completeness', 'select') THEN
    problems := problems || 'authenticated still reads v_employee_profile_completeness — it will go dark, silently, when the grant lands';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.v_employee_profile_completeness', 'select') THEN
    problems := problems || 'service_role cannot read v_employee_profile_completeness — the profile-completeness card is now blank';
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'tier-C prerequisites failed: %', array_to_string(problems, ' | ');
  END IF;

  RAISE NOTICE 'tier-C prerequisites OK: the email trigger is DEFINER and still attached, the terminal-employees RPC returns 8 granted columns and is service_role-only, and the completeness view is service_role-only';
END
$verify$;

COMMIT;
