-- v_dtr_noncompliance_incidents: the missed_day_off_soundoff arm matched the day-off sound-off with s.submitted_at::date, which is the
-- UTC date (the session time zone is UTC). A day-off sound-off filed before 08:00 Manila time is dated the previous day, so the guard's
-- day-off cell was flagged as missed although the guard had filed. The match is now on the Manila date of submitted_at, the same rule
-- as the app twin (lib/dmc/cell-compliance.ts: no day-off sound-off of the guard on that PHT date). The join also ignores soft-deleted
-- sound-offs (s.deleted_at IS NULL, as the late_start arm already does and as the app loader does): a trashed day-off sound-off must not
-- hide the missed day-off.
--
-- Hot view: edited in place from its LIVE text (pg_get_viewdef) so nothing else in it is restated by hand. Idempotent: a second run
-- finds the fixed text and does nothing (compared with whitespace collapsed, since pg_get_viewdef lays the AND terms out on lines).
-- If the anchor is missing or appears more than once the view changed under this migration: it stops (regenerate it from the live
-- text, never force). CREATE OR REPLACE VIEW keeps the grants; security_invoker is re-stated.
--
-- Rollback: pg_get_viewdef puts "AND s.deleted_at IS NULL" on its own line, so a plain-text anchor of the two terms joined by one
-- space does not match the live text. Match it whitespace-tolerantly, e.g. regexp_replace(v_def,
-- '\(s\.submitted_at AT TIME ZONE ''Asia/Manila''::text\)::date = d\.work_date\s+AND s\.deleted_at IS NULL', 's.submitted_at::date = d.work_date')
-- (check it hits exactly once first), then CREATE OR REPLACE VIEW ... WITH (security_invoker = true) AS the result.
DO $mig$
DECLARE
  v_old     constant text := 's.submitted_at::date = d.work_date';
  v_new     constant text := '(s.submitted_at AT TIME ZONE ''Asia/Manila''::text)::date = d.work_date AND s.deleted_at IS NULL';
  v_def     text;
  v_out     text;
  v_hits    int;
  problems  text[] := ARRAY[]::text[];
BEGIN
  v_def := pg_get_viewdef('public.v_dtr_noncompliance_incidents'::regclass, true);

  IF position(v_new IN regexp_replace(v_def, '\s+', ' ', 'g')) > 0 THEN
    RAISE NOTICE 'v_dtr_noncompliance_incidents already matches the live day-off sound-off on the Manila date; nothing to do';
    RETURN;
  END IF;

  v_hits := (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old);
  IF v_hits <> 1 THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents: expected the anchor "%" exactly once, found % times; regenerate this migration from the live view text',
      v_old, v_hits;
  END IF;

  v_out := rtrim(replace(v_def, v_old, v_new));
  v_out := regexp_replace(v_out, ';\s*$', '');

  EXECUTE 'CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents WITH (security_invoker = true) AS ' || v_out;

  -- postconditions
  IF NOT coalesce((SELECT c.reloptions @> ARRAY['security_invoker=true']
                     FROM pg_class c WHERE c.oid = 'public.v_dtr_noncompliance_incidents'::regclass), false) THEN
    problems := problems || format('%s lost security_invoker=true', 'v_dtr_noncompliance_incidents');
  END IF;
  v_def := pg_get_viewdef('public.v_dtr_noncompliance_incidents'::regclass, true);
  IF position(v_new IN regexp_replace(v_def, '\s+', ' ', 'g')) = 0 THEN
    problems := problems || format('the Manila-date match "%s" is not in the view', v_new);
  END IF;
  IF position(v_old IN v_def) > 0 THEN
    problems := problems || format('the old UTC-date match "%s" is still in the view', v_old);
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents day-off fix did not take effect: %', array_to_string(problems, '; ');
  END IF;
END
$mig$;
