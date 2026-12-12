-- 20261107150000_sp_visit_lock_withdraw_copy.sql
--
-- ONE message in public.sp_inspection_visit_dates_guard() (defined only in 20261104120000_sp_inspection_visit_dates.sql) gets
-- clearer copy. The refusal for a dated SP visit whose payroll period is already submitted or approved said
--   "... already submitted or approved. Ask an admin to record it."
-- and now says
--   "... already submitted or approved. If your submission is still waiting for review, open SA Payroll and tap Withdraw
--    submission, then try again. Otherwise ask an admin to record it."
-- because an SA whose own Submit is still waiting for review can undo it (Withdraw submission) and file the visit themselves;
-- "ask an admin" alone sent them the long way round.
--
-- WHO SEES IT. Only direct database writers (a PostgREST client, psql) and the logs ever see this text: the McDonald's and Planet
-- Sports forms map any 42501 / 23514 refusal containing "payroll period" to their own friendly copy
-- (lib/sa-inspections/visit-fields.ts, MSG_VISIT_PERIOD_LOCKED, which already carries the Withdraw advice), so there is NO
-- user-visible change on the forms. The text keeps both substrings the code and the SQL-arms spec key on ("payroll period",
-- "already submitted or approved"). The SQLSTATE stays 42501; the "more than 7 days ago. Ask an admin" message is correct and
-- unchanged. No other behaviour changes.
--
-- SHAPE. An in-place edit of the LIVE body inside one DO block (skill eaglewatch-db-changes, "On a HOT function"; worked example
-- 20260915160000_ci_stats_series_client_id.sql), not a restatement: a restatement installs its own pre-image and would revert any
-- edit landed in between. It reads prosrc from pg_proc, does nothing (NOTICE) when the new text is already there (re-run), RAISEs
-- when the old anchor is absent (the function was edited since: regenerate, do not force), asserts exactly one occurrence of the
-- anchor and the exact byte delta (+119), then CREATE OR REPLACEs with the same header the defining file uses. Deliberately NO
-- whole-body md5 pin. CREATE OR REPLACE keeps the owner, the ACL (EXECUTE revoked from PUBLIC, anon, authenticated) and the
-- COMMENT, so no grant statements are needed; the postconditions assert that proacl, proconfig and prosecdef came through
-- unchanged, accumulated into one typed problems list and raised once.
--
-- PROD: this changes a live function. It is applied to production only with the owner's explicit go for this migration.
-- Rollback: re-run the defining file's CREATE OR REPLACE (20261104120000, between -- BEGIN SP VISIT DATES and the REVOKE).

-- BEGIN SP VISIT LOCK COPY
DO $copy$
DECLARE
  v_fn      constant text := 'sp_inspection_visit_dates_guard';
  v_old     constant text := $old$This visit date is in a payroll period that is already submitted or approved. Ask an admin to record it.$old$;
  v_newtxt  constant text := $new$This visit date is in a payroll period that is already submitted or approved. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then try again. Otherwise ask an admin to record it.$new$;
  v_delta   constant int  := 119;
  v_src     text;
  v_new     text;
  v_acl0    text;
  v_cfg0    text[];
  v_def0    boolean;
  v_acl1    text;
  v_cfg1    text[];
  v_def1    boolean;
  v_n       int;
  v_edited  boolean := false;
  problems  text[] := '{}';
BEGIN
  SELECT p.prosrc, p.proacl::text, p.proconfig, p.prosecdef
    INTO v_src, v_acl0, v_cfg0, v_def0
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = v_fn;
  IF v_src IS NULL THEN
    RAISE EXCEPTION '% does not exist: this migration edits it, it does not create it', v_fn;
  END IF;

  IF position(v_newtxt IN v_src) > 0 THEN
    -- Already carrying the new copy (a re-run): nothing to edit, and saying so beats an anchor failure that looks like drift.
    RAISE NOTICE '% already carries the withdraw-submission copy: skipping the edit', v_fn;
  ELSE
    IF position(v_old IN v_src) = 0 THEN
      RAISE EXCEPTION '%: the payroll-period-locked message anchor is not in the live body: it has been edited since this migration was written; regenerate the edit rather than forcing it', v_fn;
    END IF;
    v_n := (length(v_src) - length(replace(v_src, v_old, ''))) / length(v_old);
    IF v_n <> 1 THEN
      RAISE EXCEPTION '%: the message anchor occurs % times in the live body, expected exactly 1', v_fn, v_n;
    END IF;

    v_new := replace(v_src, v_old, v_newtxt);
    IF v_new = v_src THEN
      RAISE EXCEPTION '%: the replacement was a no-op', v_fn;
    END IF;
    IF length(v_new) - length(v_src) <> v_delta THEN
      RAISE EXCEPTION '%: the edit changed % bytes, expected %', v_fn, length(v_new) - length(v_src), v_delta;
    END IF;

    -- Same header as the defining file (20261104120000). CREATE OR REPLACE keeps owner, ACL and COMMENT.
    EXECUTE format('CREATE OR REPLACE FUNCTION public.sp_inspection_visit_dates_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '''' AS %L', v_new);
    v_edited := true;
  END IF;

  -- Postconditions: shape of what this block just left behind. Accumulated into one typed list, raised once.
  SELECT p.prosrc, p.proacl::text, p.proconfig, p.prosecdef
    INTO v_src, v_acl1, v_cfg1, v_def1
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = v_fn;

  IF v_src IS NULL OR position(v_newtxt IN v_src) = 0 THEN
    problems := problems || format('%s does not carry the new payroll-period-locked message', v_fn);
  END IF;
  IF v_src IS NOT NULL AND position(v_old IN v_src) > 0 THEN
    problems := problems || format('%s still carries the old payroll-period-locked message', v_fn);
  END IF;
  IF v_def1 IS DISTINCT FROM true THEN
    problems := problems || format('%s is no longer SECURITY DEFINER (prosecdef = %s)', v_fn, coalesce(v_def1::text, 'NULL'));
  END IF;
  IF v_cfg1 IS DISTINCT FROM v_cfg0 THEN
    problems := problems || format('%s proconfig changed from %s to %s', v_fn, coalesce(v_cfg0::text, 'NULL'), coalesce(v_cfg1::text, 'NULL'));
  END IF;
  IF v_acl1 IS DISTINCT FROM v_acl0 THEN
    problems := problems || format('%s proacl changed from %s to %s', v_fn, coalesce(v_acl0, 'NULL'), coalesce(v_acl1, 'NULL'));
  END IF;
  SELECT count(*)::int INTO v_n
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = v_fn;
  IF v_n <> 1 THEN
    problems := problems || format('%s has %s overloads in public, expected exactly 1', v_fn, v_n);
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% copy postcondition failed (% problem(s)):\n  - %',
      v_fn, array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
  IF v_edited THEN
    RAISE NOTICE '% now carries the withdraw-submission copy', v_fn;
  END IF;
END
$copy$;
