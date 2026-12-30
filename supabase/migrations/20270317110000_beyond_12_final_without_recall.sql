-- 20270317110000_beyond_12_final_without_recall.sql
-- A Beyond 12 report can be Final when no replacement guard was called (issue #524): extra time with another cause (the client asked the
-- guard to stay, an incident, a late handover) could never be approved, because the four recalled fields were always required.
--
-- Restates ONLY beyond12__missing_final (20261205100100). New: a 'beyond_12_hours' report with ALL FOUR recalled fields blank AND a reason
-- is not asked for them. Any one of the four filled, or no reason, and today's rule applies. No new column: `reason` already exists.
-- Callers (beyond12_file, beyond12_update) are unchanged. TypeScript twin: lib/beyond-12/validate.ts.
--
-- CREATE OR REPLACE (never DROP + CREATE); the REVOKE is re-stated as for every private beyond12__ helper.

-- Fields REQUIRED for a Final report (a blank string counts as missing). Beyond 12: regular end, time out, shift, post, hazard pay, plus the
-- recalled guard, time recalled, time in and duty end unless none of the four is filled and a reason is given. Unmanned post: post, reason,
-- unmanned from; the covering guard and covered-at only together.
CREATE OR REPLACE FUNCTION public.beyond12__missing_final(r public.beyond_12_hours) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp
AS $fn$
DECLARE
  v text[] := '{}';
BEGIN
  IF r.guard_id IS NULL THEN v := array_append(v, 'guard_id'); END IF;
  IF r.incident_date IS NULL THEN v := array_append(v, 'incident_date'); END IF;
  IF coalesce(btrim(r.post_assigned), '') = '' THEN v := array_append(v, 'post_assigned'); END IF;
  -- A reason counts only if it holds a character JavaScript's trim() would keep (\s does not cover U+00A0 and others).
  IF r.report_type = 'beyond_12_hours' THEN
    IF NOT (r.recalled_guard_id IS NULL AND r.recalled_at IS NULL AND r.recalled_time_in_at IS NULL AND r.recalled_duty_end_at IS NULL
            AND coalesce(r.reason ~ '[^ \t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', false)) THEN
      IF r.recalled_guard_id IS NULL THEN v := array_append(v, 'recalled_guard_id'); END IF;
      IF r.recalled_at IS NULL THEN v := array_append(v, 'recalled_at'); END IF;
      IF r.recalled_time_in_at IS NULL THEN v := array_append(v, 'recalled_time_in_at'); END IF;
      IF r.recalled_duty_end_at IS NULL THEN v := array_append(v, 'recalled_duty_end_at'); END IF;
    END IF;
    IF r.regular_end_at IS NULL THEN v := array_append(v, 'regular_end_at'); END IF;
    IF r.time_out_at IS NULL THEN v := array_append(v, 'time_out_at'); END IF;
    IF r.shift IS NULL THEN v := array_append(v, 'shift'); END IF;
    IF r.hazard_pay IS NULL THEN v := array_append(v, 'hazard_pay'); END IF;
  ELSE
    IF NOT coalesce(r.reason ~ '[^ \t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', false) THEN v := array_append(v, 'reason'); END IF;
    IF r.unmanned_from_at IS NULL THEN v := array_append(v, 'unmanned_from_at'); END IF;
    IF r.recalled_guard_id IS NOT NULL AND r.recalled_time_in_at IS NULL THEN v := array_append(v, 'recalled_time_in_at'); END IF;
    IF r.recalled_time_in_at IS NOT NULL AND r.recalled_guard_id IS NULL THEN v := array_append(v, 'recalled_guard_id'); END IF;
  END IF;
  RETURN v;
END
$fn$;

REVOKE ALL ON FUNCTION public.beyond12__missing_final(public.beyond_12_hours) FROM PUBLIC, anon, authenticated, service_role;
