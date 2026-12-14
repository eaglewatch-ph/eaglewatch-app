-- 20270217100200_contact_differs_from_old_site.sql
--
-- "Contact number differs from old site": the list behind the third view of the Accessibility page's Flags tab, and the one-click "Use old site's number" that goes with it.
--
-- WHY. The roster import treats the old site as master: it overwrites the app's contact number with the sheet's unless the number was confirmed (a guard's Accessibility form, or an admin's
-- link-time replacement: 20270217100000 / 20270217100100). An admin cannot see which guards that will happen to. This lists the guards whose number in the NEWEST FINISHED-OK import run's snapshot
-- (old_site_guard_details) differs from the number on file, says where the number on file came from, and whether the next import will keep it or put the old site's back.
--
-- THE SNAPSHOT. Both functions read the same one: the newest run that has snapshot rows AND finished ok (roster_import_runs.finished_at is set and ok). A run still open, or one that
-- died after a chunk committed, holds only some guards' rows and provisional numbers (a later chunk can change a guard's winning value), so it is ignored until it finishes ok; the list
-- then shows the last complete import, and the write cannot accept a number a later chunk may change.
--
-- WHAT. Two SECURITY DEFINER functions, service role only (the admin client calls them behind the page's gate; each re-checks the actor in SQL):
--   * accessibility_contact_differs_list(p_actor, p_limit, p_offset): any ACTIVE admin-tier actor (as accessibility_address_hr_list). Row = a guard of that snapshot whose readable old-site number
--     (_old_site_phone_readable, digits present) is not the normalised number on file (_old_site_norm_phone); placeholders (employees.is_placeholder) and blank app numbers (the import fills those
--     itself) are not listed. The page is cut in SQL and every row carries total_count (the API returns at most 1,000 rows per call); order = name, guard code, id (unique).
--     old_site_number = the number a "use the old site's number" write would store (the first comma-separated number of the cell), so the admin sees what is saved.
--     app_source / app_source_at = the latest confirmation of the number on file: the newer of the guard's own Accessibility-form report (as the import's lateral: submitted_at, not
--     submitted_at_repaired, by the guard's own account) and the newest link confirmation THAT STORED THE NUMBER NOW ON FILE (a link whose number was since edited is not the source):
--     'guard' | 'account_link' | 'other' (no such confirmation; an HR edit or the import). A confirmation counts as the source only when it stored the number now on file: a link's number
--     and a guard report's contact_number are each compared (normalised) with it, so a number HR typed later is 'other'. will_keep (time-only, as the import: it protects on the report time alone) = the import's own rule for the contact number: the newest confirmation falls on or after the Manila
--     midnight that ends contact_since (the old site's value first seen); it is a forecast: the old site changing the value again before the import resets contact_since.
--     A guard is also left out when a run NEWER than the snapshot's (open, or died after a chunk committed) holds a row for the guard whose number is the one now on file: that run has already
--     written the newer old-site number, so the snapshot's is superseded.
--   * accessibility_contact_use_old_site(p_actor, p_employee_id, p_seen_app_number, p_seen_old_number): an active admin who also holds the Human Resources EDIT right (the link replace's rule:
--     super_admin / department_manager, or a classification with no all/write restriction on human-resources; the shared advisory key K is taken shared first, as the link does). Locks the
--     actor's profile, then the employee row, re-reads the snapshot's number, and writes employees.contact_number = the old site's first number ONLY when (1) the guard is still listed, (2) the
--     number on file is still what the admin saw and (3) the old site's number is still what the admin saw. Otherwise nothing is written and the answer says why. The employees edit-history
--     trigger records the change (the caller passes the actor header); the caller writes the audit row. Answer: {ok, code}; codes: ok | not_allowed | no_edit_right | not_found | not_listed |
--     stale_app | stale_old (stale_old also when a newer run's row for the guard carries the number now on file, as above).
--
-- ROLLBACK. DROP FUNCTION public.accessibility_contact_differs_list(uuid, integer, integer); DROP FUNCTION public.accessibility_contact_use_old_site(uuid, uuid, text, text). No data to undo.

CREATE OR REPLACE FUNCTION public.accessibility_contact_differs_list(p_actor uuid, p_limit integer DEFAULT NULL, p_offset integer DEFAULT 0)
RETURNS TABLE (
  code text, total_count integer,
  employee_id uuid, guard_name text, guard_code text, detachment_name text,
  app_number text, app_source text, app_source_at timestamptz,
  old_site_number text, old_site_export_day date, will_keep boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
#variable_conflict use_column
BEGIN
  IF NOT public._aac_actor_is_admin(p_actor) THEN
    code := 'not_allowed'; RETURN NEXT; RETURN;
  END IF;

  RETURN QUERY
  WITH latest AS (
    SELECT max(s.import_run_id) AS run_id
      FROM public.old_site_guard_details s
      JOIN public.roster_import_runs r ON r.run_id = s.import_run_id
     WHERE r.finished_at IS NOT NULL AND r.ok
  ),
  diff AS (
    SELECT e.id AS employee_id, e.full_name, e.guard_code, e.detachment_id, e.contact_number AS app_number,
           s.contact_number AS old_number, s.export_day, COALESCE(s.contact_since, s.export_day) AS since, e.user_id, e.linked_user_ids
      FROM public.old_site_guard_details s
      JOIN latest l ON l.run_id = s.import_run_id
      JOIN public.employees e ON e.id = s.employee_id
     WHERE NOT e.is_placeholder
       AND public._old_site_phone_readable(s.contact_number)
       AND public._old_site_norm_phone(s.contact_number) !~ '^text:'
       AND btrim(COALESCE(e.contact_number, '')) <> ''
       AND public._old_site_norm_phone(s.contact_number) IS DISTINCT FROM public._old_site_norm_phone(e.contact_number)
       -- a newer run (open or dead) already wrote its number onto the employee: the snapshot's number is superseded
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          WHERE x.employee_id = e.id AND x.import_run_id > s.import_run_id
            AND public._old_site_phone_readable(x.contact_number)
            AND public._old_site_norm_phone(x.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(e.contact_number))
  ),
  paged AS (
    SELECT d.*, (count(*) OVER ())::integer AS total
      FROM diff d
     ORDER BY d.full_name NULLS LAST, d.guard_code NULLS LAST, d.employee_id
     LIMIT (CASE WHEN p_limit IS NULL THEN NULL ELSE GREATEST(p_limit, 0) END) OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT 'ok'::text, p.total,
         p.employee_id, p.full_name, p.guard_code, dt.name,
         p.app_number,
         src.kind,
         CASE src.kind WHEN 'guard' THEN acc.at WHEN 'account_link' THEN lnk.at END,
         btrim(split_part(p.old_number, ',', 1)), p.export_day,
         COALESCE(GREATEST(acc.at, lnk.at) >= (p.since + 1)::timestamp AT TIME ZONE 'Asia/Manila', false)
    FROM paged p
    LEFT JOIN public.detachments dt ON dt.id = p.detachment_id
    LEFT JOIN LATERAL (
      SELECT ar.submitted_at AS at,
             COALESCE(public._old_site_norm_phone(ar.contact_number) = public._old_site_norm_phone(p.app_number), false) AS same
        FROM public.accessibility_reports ar
       WHERE ar.employee_id = p.employee_id
         AND ar.submitted_at <= clock_timestamp()
         AND NOT ar.submitted_at_repaired
         AND (ar.submitted_by = p.user_id OR ar.submitted_by = ANY (COALESCE(p.linked_user_ids, '{}'::uuid[])))
       ORDER BY ar.submitted_at DESC, ar.id DESC
       LIMIT 1
    ) acc ON true
    LEFT JOIN LATERAL (
      SELECT cc.confirmed_at AS at,
             COALESCE(public._old_site_norm_phone(cc.contact_number) = public._old_site_norm_phone(p.app_number), false) AS same
        FROM public.employee_contact_confirmations cc
       WHERE cc.employee_id = p.employee_id
         AND cc.confirmed_at <= clock_timestamp()
       ORDER BY cc.confirmed_at DESC, cc.id DESC
       LIMIT 1
    ) lnk ON true
    CROSS JOIN LATERAL (
      -- a confirmation counts as the source only when it stored the number now on file (the guard's report and the link are each compared; a no-value number on either side matches nothing); will_keep below stays time-only
      SELECT CASE WHEN NOT COALESCE(acc.same, false) AND NOT COALESCE(lnk.same, false) THEN 'other'
                  WHEN NOT COALESCE(lnk.same, false) OR (COALESCE(acc.same, false) AND acc.at >= lnk.at) THEN 'guard'
                  ELSE 'account_link' END AS kind
    ) src
   ORDER BY p.full_name NULLS LAST, p.guard_code NULLS LAST, p.employee_id;
END
$fn$;

CREATE OR REPLACE FUNCTION public.accessibility_contact_use_old_site(p_actor uuid, p_employee_id uuid, p_seen_app_number text, p_seen_old_number text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_status  text;
  v_roles   text[];
  v_cls     text[];
  v_have    boolean := false;
  v_app     text;
  v_old     text;
  v_n       integer;
  v_pr      record;
  v_newer   boolean;
  v_run     public.old_site_guard_details.import_run_id%TYPE;
BEGIN
  -- the HR edit right is read from admin_section_restrictions: take the shared key its writers take exclusively, so a restriction cannot commit between this check and the write
  -- (the link replace does the same). A separate statement: every statement after the wait reads a fresh snapshot under READ COMMITTED.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('website_leads_edit_right', 0));

  FOR v_pr IN SELECT p.status, p.roles, p.admin_classifications FROM public.profiles p WHERE p.id = p_actor FOR NO KEY UPDATE LOOP
    v_status := v_pr.status; v_roles := v_pr.roles; v_cls := v_pr.admin_classifications; v_have := true;
  END LOOP;
  IF NOT v_have OR v_status IS DISTINCT FROM 'active' OR NOT COALESCE(public.has_admin_tier_role(v_roles), false) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_allowed');
  END IF;
  IF NOT (v_roles && ARRAY['super_admin', 'department_manager']::text[] OR public.resignation_section_edit_ok(v_cls, 'human-resources')) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'no_edit_right');
  END IF;

  SELECT e.contact_number INTO v_app FROM public.employees e WHERE e.id = p_employee_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;

  -- the snapshot's number (newest finished-ok run with rows), read under the employee lock; the same snapshot and listing rule as accessibility_contact_differs_list. Its run id is saved
  -- (v_run) so the newer-run check below compares with the run v_old came from, not a snapshot resolved again after a run may have finished in between
  SELECT s.contact_number, s.import_run_id INTO v_old, v_run
    FROM public.old_site_guard_details s
    JOIN public.employees e ON e.id = s.employee_id
   WHERE s.employee_id = p_employee_id
     AND s.import_run_id = (SELECT max(x.import_run_id) FROM public.old_site_guard_details x
                              JOIN public.roster_import_runs r ON r.run_id = x.import_run_id WHERE r.finished_at IS NOT NULL AND r.ok)
     AND NOT e.is_placeholder
     AND public._old_site_phone_readable(s.contact_number)
     AND public._old_site_norm_phone(s.contact_number) !~ '^text:';
  IF v_old IS NULL
     OR btrim(COALESCE(v_app, '')) = ''
     OR public._old_site_norm_phone(v_old) IS NOT DISTINCT FROM public._old_site_norm_phone(v_app) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_listed');
  END IF;
  IF COALESCE(btrim(v_app), '') IS DISTINCT FROM COALESCE(btrim(p_seen_app_number), '') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_app');
  END IF;
  IF public._old_site_norm_phone(v_old) IS DISTINCT FROM public._old_site_norm_phone(p_seen_old_number) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_old');
  END IF;
  -- a newer run (open or dead) already wrote its number onto the employee: the snapshot's number is superseded (as the list leaves the guard out)
  SELECT EXISTS (
    SELECT 1 FROM public.old_site_guard_details x
     WHERE x.employee_id = p_employee_id
       AND x.import_run_id > v_run
       AND public._old_site_phone_readable(x.contact_number)
       AND public._old_site_norm_phone(x.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(v_app)) INTO v_newer;
  IF v_newer THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_old');
  END IF;

  UPDATE public.employees SET contact_number = btrim(split_part(v_old, ',', 1)) WHERE id = p_employee_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'use_old_site_no_row_written';
  END IF;
  RETURN jsonb_build_object('ok', true, 'code', 'ok');
END
$fn$;

COMMENT ON FUNCTION public.accessibility_contact_differs_list(uuid, integer, integer) IS
  'Guards whose readable old-site contact number (newest finished-ok import run) differs from the number on file, with the latest confirmation of the number on file and whether the next import keeps it; the number shown is the one a use-old-site write stores; any active admin, paged in SQL (total_count on every row); one not_allowed row otherwise. SECURITY DEFINER, service role only.';
COMMENT ON FUNCTION public.accessibility_contact_use_old_site(uuid, uuid, text, text) IS
  'Writes the old site''s contact number onto an employee listed by accessibility_contact_differs_list, only when the number on file and the old site''s number are still what the admin saw; needs an active admin with the Human Resources edit right. SECURITY DEFINER, service role only.';

REVOKE ALL ON FUNCTION public.accessibility_contact_differs_list(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_contact_use_old_site(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_contact_differs_list(uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_contact_use_old_site(uuid, uuid, text, text) TO service_role;

-- Postconditions (shape only, accumulated into one report): the two functions exist, are DEFINER with search_path '', closed to sessions, and the list refuses an unknown actor.
-- replay-ok: shape assertions over the functions this file wrote, no target rows
DO $verify$
DECLARE
  problems text[] := '{}';
  v_fn     text;
  v_row    record;
  v_json   jsonb;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.accessibility_contact_differs_list(uuid, integer, integer)',
    'public.accessibility_contact_use_old_site(uuid, uuid, text, text)'] LOOP
    IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=""']::text[] FROM pg_proc p WHERE p.oid = v_fn::regprocedure) THEN
      problems := problems || format('%s is not SECURITY DEFINER with search_path ""', v_fn);
    END IF;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      problems := problems || format('service_role cannot EXECUTE %s', v_fn);
    END IF;
    IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      problems := problems || format('anon or authenticated can EXECUTE %s', v_fn);
    END IF;
  END LOOP;
  SELECT * INTO v_row FROM public.accessibility_contact_differs_list('00000000-0000-0000-0000-000000000000'::uuid, 10, 0);
  IF v_row.code IS DISTINCT FROM 'not_allowed' THEN
    problems := problems || format('the list answered %s for an unknown actor, expected not_allowed', v_row.code);
  END IF;
  v_json := public.accessibility_contact_use_old_site('00000000-0000-0000-0000-000000000000'::uuid, '00000000-0000-0000-0000-000000000000'::uuid, NULL, NULL);
  IF v_json ->> 'code' IS DISTINCT FROM 'not_allowed' THEN
    problems := problems || format('the use-old-site call answered %s for an unknown actor, expected not_allowed', v_json ->> 'code');
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270217100200 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
