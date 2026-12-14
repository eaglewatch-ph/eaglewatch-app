-- 20270218100000_old_site_differences.sql
--
-- "Old site differences": the Contact-differs list of the Accessibility page's Flags tab (20270217100200) now covers three fields, one row per guard and differing field:
-- contact number, civil status, address (street + city). The list function is replaced (new name, new shape); a second one-click write, for civil status, joins the contact one.
--
-- WHY. The roster import treats the old site as master for contact number and civil status unless the app's value was confirmed after the old site's value was first seen; it never
-- changes an existing guard's street or city. An admin could only see the contact number; civil status and address differences were invisible. The owner also found the table cramped,
-- so the app's and the old site's value now sit side by side (the page is rebuilt in the same PR).
--
-- THE SNAPSHOT (unchanged from 20270217100200). Both reads below use the newest run that has snapshot rows AND finished ok (roster_import_runs.finished_at set, ok). A run still open, or one
-- that died after a chunk committed, holds only some guards' rows and provisional values, so it is ignored until it finishes ok. A field is also left out ("superseded") when a run NEWER than
-- the snapshot's holds a row for the guard that already carries the value now on file: that run has written it.
--
-- WHAT.
--   * public._old_site_norm_text(t): IMMUTABLE INVOKER, search_path ''. Comparison key of a free-text old-site cell (street, city): trimmed with the same Unicode space class as _old_site_norm_civil,
--     inner whitespace collapsed to one space, lower-cased; the no-value spellings of _old_site_norm_civil ('', 'n/a', '-', ...) give NULL.
--   * public.accessibility_old_site_differences_list(p_actor, p_limit, p_offset) replaces accessibility_contact_differs_list (dropped by 20270218100100 once the new code is live, no shim). Any ACTIVE admin-tier actor, else one
--     not_allowed row. One row per (guard, field) of the snapshot, field = 'contact' | 'civil_status' | 'address'; placeholders (employees.is_placeholder) never listed. Columns: code,
--     total_count (the whole list, on every row; the API returns at most 1,000 rows per call), employee_id, guard_name, guard_code, detachment_name, field, app_value, app_source
--     ('guard' | 'account_link' | 'other'), app_source_at, old_site_value, old_site_export_day, will_keep. Order (unique): guard name, guard code, employee id, field (contact, civil_status, address).
--       contact      exactly as 20270217100200: the old site's first number is readable and differs (normalised) from a non-blank number on file; old_site_value = that first number; source = the
--                    newer of the guard's own Accessibility report and the newest link confirmation that stored the number now on file; will_keep = that newest confirmation falls on or after the
--                    Manila midnight ending the day the NEXT sheet would date the number to (see "since" below).
--       civil_status the old site's value is one the parser accepts (_old_site_civil_readable) and differs (_old_site_norm_civil) from a non-blank civil status on file (the import fills a blank
--                    one itself, so a blank is not listed); old_site_value = the normalised (lower-case) value, the form the import stores and a write would store; source = 'guard' when the
--                    guard's latest qualifying Accessibility report (the import's lateral: submitted_at, not submitted_at_repaired, by the guard's own account) carries the civil status now on file,
--                    else 'other' (a link confirmation never records civil status); will_keep = that report falls on or after the Manila midnight ending the day the next sheet would date the value to (the import's own rule:
--                    civil status is protected by an Accessibility report alone).
--       address      street and city are each compared on _old_site_norm_text, and only where the old site has a value (a blank old-site part observes nothing); one row when either part differs.
--                    The import never writes street or city of an existing guard (not even a blank one), so a blank app address IS listed. app_value / old_site_value = "street, city" of each side
--                    (app_value is an empty text when the app holds neither). source = 'guard' when the address now on file is the one accessibility_address_confirmed holds from a SUPERVISOR's
--                    confirmation of the guard's update (app_source_at = its confirmed_at), else 'other'; will_keep is always true (the import never changes it). Address rows are show-only: there is
--                    no write for them.
--   * public.accessibility_civil_use_old_site(p_actor, p_employee_id, p_seen_app_value, p_seen_old_value) mirrors accessibility_contact_use_old_site: an active admin who also holds the Human
--     Resources EDIT right; the shared advisory key first, then the actor's profile lock, then the employee row lock; the snapshot is re-read with its run id; writes employees.civil_status =
--     the normalised old-site value ONLY when the guard is still listed and both values are still what the admin saw. Answer {ok, code}: ok | not_allowed | no_edit_right | not_found |
--     not_listed | stale_app | stale_old (stale_old also when a newer run's row carries the civil status now on file). The caller writes the audit row.
--   * accessibility_contact_use_old_site is unchanged.
--
-- "since" (both fields). The import dates a value by the NEWEST earlier run's saved set of seen values, whatever that run's status (an open or dead run counts). The forecast reads the same
-- set for the snapshot's value: found, that day; not found (a newer run saw only other values, so the next sheet's value would be a change that re-dates it), no day and will_keep false.
-- A guard with no saved set keeps the snapshot's own since.
--
-- ROLLBACK. DROP FUNCTION public.accessibility_civil_use_old_site(uuid, uuid, text, text); DROP FUNCTION public.accessibility_old_site_differences_list(uuid, integer, integer);
-- DROP FUNCTION public._old_site_norm_text(text); then re-create accessibility_contact_differs_list from 20270217100200 (needed only if 20270218100100 was also applied). No data to undo.

CREATE OR REPLACE FUNCTION public._old_site_norm_text(t text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  -- whitespace (the class Python's str.strip() removes) collapsed to one space, then trimmed, lower-cased and the no-value spellings emptied by _old_site_norm_civil
  SELECT public._old_site_norm_civil(regexp_replace(t, '[ \t\n\r\f\v\x1c-\x1f\x85   -     　]+', ' ', 'g'))
$$;

REVOKE ALL ON FUNCTION public._old_site_norm_text(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._old_site_norm_text(text) TO service_role;

CREATE OR REPLACE FUNCTION public.accessibility_old_site_differences_list(p_actor uuid, p_limit integer DEFAULT NULL, p_offset integer DEFAULT 0)
RETURNS TABLE (
  code text, total_count integer,
  employee_id uuid, guard_name text, guard_code text, detachment_name text,
  field text, app_value text, app_source text, app_source_at timestamptz,
  old_site_value text, old_site_export_day date, will_keep boolean)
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
  snap AS (
    SELECT e.id AS employee_id, e.full_name, e.guard_code, e.detachment_id, e.user_id, e.linked_user_ids,
           e.contact_number AS e_contact, e.civil_status AS e_civil, e.street AS e_street, e.city AS e_city,
           s.import_run_id AS run_id, s.contact_number AS o_contact, s.civil_status AS o_civil, s.street AS o_street, s.city AS o_city,
           s.export_day,
           -- the day the NEXT sheet would date the snapshot's value to, read as the importer reads it (20270124100500): the newest run's saved set of values with the day each was
           -- first seen, WHATEVER that run's status (an open or dead run counts). The value in it: that day. Not in it: the sheet would show it as a change and re-date it to its own
           -- day, so NULL here (will_keep false). The importer calls the guard CHANGED when ANY readable value of the sheet is missing from that set, so a value of the snapshot's own set that
           -- the newest set lacks (a two-row sheet, the newer run saved only one of the pair) also gives NULL. No saved set at all: the snapshot's own since.
           CASE WHEN pcs.contact_seen IS NULL THEN COALESCE(s.contact_since, s.export_day)
                WHEN EXISTS (SELECT 1 FROM jsonb_object_keys(s.contact_seen) AS k(v) WHERE (pcs.contact_seen ->> k.v) IS NULL) THEN NULL
                ELSE (pcs.contact_seen ->> public._old_site_norm_phone(s.contact_number))::date END AS contact_next_since,
           CASE WHEN pvs.civil_seen IS NULL THEN COALESCE(s.civil_status_since, s.export_day)
                WHEN EXISTS (SELECT 1 FROM jsonb_object_keys(s.civil_seen) AS k(v) WHERE (pvs.civil_seen ->> k.v) IS NULL) THEN NULL
                ELSE (pvs.civil_seen ->> public._old_site_norm_civil(s.civil_status))::date END AS civil_next_since
      FROM public.old_site_guard_details s
      JOIN latest l ON l.run_id = s.import_run_id
      JOIN public.employees e ON e.id = s.employee_id
      LEFT JOIN LATERAL (
        SELECT x.contact_seen FROM public.old_site_guard_details x
         WHERE x.employee_id = s.employee_id AND x.contact_seen <> '{}'::jsonb
         ORDER BY x.import_run_id DESC LIMIT 1
      ) pcs ON true
      LEFT JOIN LATERAL (
        SELECT x.civil_seen FROM public.old_site_guard_details x
         WHERE x.employee_id = s.employee_id AND x.civil_seen <> '{}'::jsonb
         ORDER BY x.import_run_id DESC LIMIT 1
      ) pvs ON true
     WHERE NOT e.is_placeholder
  ),
  diff AS (
    -- contact number (20270217100200's rule)
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_city, sn.export_day,
           'contact'::text AS fld, 1 AS ord, sn.e_contact AS app_val, btrim(split_part(sn.o_contact, ',', 1)) AS old_val,
           sn.contact_next_since AS since
      FROM snap sn
     WHERE public._old_site_phone_readable(sn.o_contact)
       AND public._old_site_norm_phone(sn.o_contact) !~ '^text:'
       AND btrim(COALESCE(sn.e_contact, '')) <> ''
       AND public._old_site_norm_phone(sn.o_contact) IS DISTINCT FROM public._old_site_norm_phone(sn.e_contact)
       -- a newer run (open or dead) already wrote its number onto the employee: the snapshot's number is superseded
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            AND public._old_site_phone_readable(x.contact_number)
            AND public._old_site_norm_phone(x.contact_number) IS NOT DISTINCT FROM public._old_site_norm_phone(sn.e_contact))
    UNION ALL
    -- civil status: the import fills a blank one itself, so only a non-blank one on file is listed
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_city, sn.export_day,
           'civil_status'::text, 2, sn.e_civil, public._old_site_norm_civil(sn.o_civil),
           sn.civil_next_since
      FROM snap sn
     WHERE public._old_site_civil_readable(sn.o_civil)
       AND NOT (sn.e_civil IS NULL OR sn.e_civil ~ '^[ \t\n\r\f\v\x1c-\x1f\x85   -     　]*$')
       AND public._old_site_norm_civil(sn.o_civil) IS DISTINCT FROM public._old_site_norm_civil(sn.e_civil)
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            AND public._old_site_civil_readable(x.civil_status)
            AND public._old_site_norm_civil(x.civil_status) IS NOT DISTINCT FROM public._old_site_norm_civil(sn.e_civil))
    UNION ALL
    -- address: each part compared only where the old site has a value; the import never writes an existing guard's street or city
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_city, sn.export_day,
           'address'::text, 3,
           concat_ws(', ', NULLIF(btrim(sn.e_street), ''), NULLIF(btrim(sn.e_city), '')),
           concat_ws(', ', CASE WHEN public._old_site_norm_text(sn.o_street) IS NOT NULL THEN btrim(sn.o_street) END,
                           CASE WHEN public._old_site_norm_text(sn.o_city) IS NOT NULL THEN btrim(sn.o_city) END),
           sn.export_day
      FROM snap sn
     WHERE (public._old_site_norm_text(sn.o_street) IS NOT NULL OR public._old_site_norm_text(sn.o_city) IS NOT NULL)
       AND ((public._old_site_norm_text(sn.o_street) IS NOT NULL AND public._old_site_norm_text(sn.o_street) IS DISTINCT FROM public._old_site_norm_text(sn.e_street))
         OR (public._old_site_norm_text(sn.o_city) IS NOT NULL AND public._old_site_norm_text(sn.o_city) IS DISTINCT FROM public._old_site_norm_text(sn.e_city)))
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            AND (public._old_site_norm_text(x.street) IS NOT NULL OR public._old_site_norm_text(x.city) IS NOT NULL)
            AND NOT (public._old_site_norm_text(x.street) IS NOT NULL AND public._old_site_norm_text(x.street) IS DISTINCT FROM public._old_site_norm_text(sn.e_street))
            AND NOT (public._old_site_norm_text(x.city) IS NOT NULL AND public._old_site_norm_text(x.city) IS DISTINCT FROM public._old_site_norm_text(sn.e_city)))
  ),
  paged AS (
    SELECT d.*, (count(*) OVER ())::integer AS total
      FROM diff d
     ORDER BY d.full_name NULLS LAST, d.guard_code NULLS LAST, d.employee_id, d.ord
     LIMIT (CASE WHEN p_limit IS NULL THEN NULL ELSE GREATEST(p_limit, 0) END) OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  SELECT 'ok'::text, p.total,
         p.employee_id, p.full_name, p.guard_code, dt.name,
         p.fld, p.app_val,
         CASE p.fld WHEN 'contact' THEN src.kind
                    WHEN 'civil_status' THEN CASE WHEN COALESCE(acc.same_civil, false) THEN 'guard' ELSE 'other' END
                    ELSE CASE WHEN adr.confirmed_at IS NOT NULL THEN 'guard' ELSE 'other' END END,
         CASE p.fld WHEN 'contact' THEN CASE src.kind WHEN 'guard' THEN acc.at WHEN 'account_link' THEN lnk.at END
                    WHEN 'civil_status' THEN CASE WHEN COALESCE(acc.same_civil, false) THEN acc.at END
                    ELSE adr.confirmed_at END,
         p.old_val, p.export_day,
         CASE p.fld WHEN 'contact' THEN COALESCE(GREATEST(acc.at, lnk.at) >= (p.since + 1)::timestamp AT TIME ZONE 'Asia/Manila', false)
                    WHEN 'civil_status' THEN COALESCE(acc.at >= (p.since + 1)::timestamp AT TIME ZONE 'Asia/Manila', false)
                    ELSE true END
    FROM paged p
    LEFT JOIN public.detachments dt ON dt.id = p.detachment_id
    LEFT JOIN LATERAL (
      -- the guard's latest qualifying Accessibility report (the import's lateral: submitted_at, not repaired, by the guard's own account); same_* = it carries the value now on file
      SELECT ar.submitted_at AS at,
             COALESCE(public._old_site_norm_phone(ar.contact_number) = public._old_site_norm_phone(p.e_contact), false) AS same_contact,
             COALESCE(public._old_site_norm_civil(ar.civil_status) = public._old_site_norm_civil(p.e_civil), false) AS same_civil
        FROM public.accessibility_reports ar
       WHERE p.fld <> 'address'
         AND ar.employee_id = p.employee_id
         AND ar.submitted_at <= clock_timestamp()
         AND NOT ar.submitted_at_repaired
         AND (ar.submitted_by = p.user_id OR ar.submitted_by = ANY (COALESCE(p.linked_user_ids, '{}'::uuid[])))
       ORDER BY ar.submitted_at DESC, ar.id DESC
       LIMIT 1
    ) acc ON true
    LEFT JOIN LATERAL (
      SELECT cc.confirmed_at AS at,
             COALESCE(public._old_site_norm_phone(cc.contact_number) = public._old_site_norm_phone(p.e_contact), false) AS same
        FROM public.employee_contact_confirmations cc
       WHERE p.fld = 'contact'
         AND cc.employee_id = p.employee_id
         AND cc.confirmed_at <= clock_timestamp()
       ORDER BY cc.confirmed_at DESC, cc.id DESC
       LIMIT 1
    ) lnk ON true
    LEFT JOIN LATERAL (
      -- the address now on file is the one a supervisor confirmed from the guard's own update
      SELECT ac.confirmed_at
        FROM public.accessibility_address_confirmed ac
       WHERE p.fld = 'address'
         AND ac.employee_id = p.employee_id
         AND ac.source = 'supervisor'
         AND ac.confirmed_at <= clock_timestamp()
         AND public._old_site_norm_text(ac.street) IS NOT DISTINCT FROM public._old_site_norm_text(p.e_street)
         AND public._old_site_norm_text(ac.city) IS NOT DISTINCT FROM public._old_site_norm_text(p.e_city)
    ) adr ON true
    CROSS JOIN LATERAL (
      -- a confirmation counts as the contact number's source only when it stored the number now on file (the guard's report and the link are each compared; a no-value number matches nothing); will_keep stays time-only
      SELECT CASE WHEN NOT COALESCE(acc.same_contact, false) AND NOT COALESCE(lnk.same, false) THEN 'other'
                  WHEN NOT COALESCE(lnk.same, false) OR (COALESCE(acc.same_contact, false) AND acc.at >= lnk.at) THEN 'guard'
                  ELSE 'account_link' END AS kind
    ) src
   ORDER BY p.full_name NULLS LAST, p.guard_code NULLS LAST, p.employee_id, p.ord;
END
$fn$;

CREATE OR REPLACE FUNCTION public.accessibility_civil_use_old_site(p_actor uuid, p_employee_id uuid, p_seen_app_value text, p_seen_old_value text)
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
  -- the HR edit right is read from admin_section_restrictions: take the shared key its writers take exclusively (as the contact write and the link replace do), as its own statement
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

  SELECT e.civil_status INTO v_app FROM public.employees e WHERE e.id = p_employee_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;

  -- the snapshot's civil status (newest finished-ok run with rows), read under the employee lock, with its run id saved for the newer-run check below
  SELECT s.civil_status, s.import_run_id INTO v_old, v_run
    FROM public.old_site_guard_details s
    JOIN public.employees e ON e.id = s.employee_id
   WHERE s.employee_id = p_employee_id
     AND s.import_run_id = (SELECT max(x.import_run_id) FROM public.old_site_guard_details x
                              JOIN public.roster_import_runs r ON r.run_id = x.import_run_id WHERE r.finished_at IS NOT NULL AND r.ok)
     AND NOT e.is_placeholder
     AND public._old_site_civil_readable(s.civil_status);
  IF v_old IS NULL
     OR v_app IS NULL OR v_app ~ '^[ \t\n\r\f\v\x1c-\x1f\x85   -     　]*$'
     OR public._old_site_norm_civil(v_old) IS NOT DISTINCT FROM public._old_site_norm_civil(v_app) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_listed');
  END IF;
  IF COALESCE(btrim(v_app), '') IS DISTINCT FROM COALESCE(btrim(p_seen_app_value), '') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_app');
  END IF;
  IF public._old_site_norm_civil(v_old) IS DISTINCT FROM public._old_site_norm_civil(p_seen_old_value) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_old');
  END IF;
  -- a newer run (open or dead) already wrote its civil status onto the employee: the snapshot's value is superseded (as the list leaves it out)
  SELECT EXISTS (
    SELECT 1 FROM public.old_site_guard_details x
     WHERE x.employee_id = p_employee_id
       AND x.import_run_id > v_run
       AND public._old_site_civil_readable(x.civil_status)
       AND public._old_site_norm_civil(x.civil_status) IS NOT DISTINCT FROM public._old_site_norm_civil(v_app)) INTO v_newer;
  IF v_newer THEN
    RETURN jsonb_build_object('ok', false, 'code', 'stale_old');
  END IF;

  -- the form the roster import stores: the normalised (lower-case) value
  UPDATE public.employees SET civil_status = public._old_site_norm_civil(v_old) WHERE id = p_employee_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'use_old_site_no_row_written';
  END IF;
  RETURN jsonb_build_object('ok', true, 'code', 'ok');
END
$fn$;

COMMENT ON FUNCTION public.accessibility_old_site_differences_list(uuid, integer, integer) IS
  'One row per guard and field (contact, civil_status, address) where the newest finished-ok import run''s old-site value differs from the one on file, with the app''s value, its source, the old site''s value (the one a use-old-site write stores) and whether the next import keeps the app''s; any active admin, paged in SQL (total_count on every row); one not_allowed row otherwise. SECURITY DEFINER, service role only.';
COMMENT ON FUNCTION public.accessibility_civil_use_old_site(uuid, uuid, text, text) IS
  'Writes the old site''s civil status onto an employee listed by accessibility_old_site_differences_list, only when the civil status on file and the old site''s are still what the admin saw; needs an active admin with the Human Resources edit right. SECURITY DEFINER, service role only.';
COMMENT ON FUNCTION public._old_site_norm_text(text) IS
  'Comparison key of a free-text old-site cell (street, city): Unicode-space trimmed, inner whitespace collapsed, lower-cased; no-value spellings give NULL.';

REVOKE ALL ON FUNCTION public.accessibility_old_site_differences_list(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accessibility_civil_use_old_site(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_old_site_differences_list(uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.accessibility_civil_use_old_site(uuid, uuid, text, text) TO service_role;

-- Postconditions (shape only, accumulated into one report): the new functions exist, are DEFINER with search_path '', closed to sessions, refuse an unknown actor. The old contact list is dropped by 20270218100100 once the deploy is live, so it is still there after this file alone.
-- replay-ok: shape assertions over the functions this file wrote, no target rows
DO $verify$
DECLARE
  problems text[] := '{}';
  v_fn     text;
  v_row    record;
  v_json   jsonb;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.accessibility_old_site_differences_list(uuid, integer, integer)',
    'public.accessibility_civil_use_old_site(uuid, uuid, text, text)'] LOOP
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
  SELECT * INTO v_row FROM public.accessibility_old_site_differences_list('00000000-0000-0000-0000-000000000000'::uuid, 10, 0);
  IF v_row.code IS DISTINCT FROM 'not_allowed' THEN
    problems := problems || format('the list answered %s for an unknown actor, expected not_allowed', v_row.code);
  END IF;
  v_json := public.accessibility_civil_use_old_site('00000000-0000-0000-0000-000000000000'::uuid, '00000000-0000-0000-0000-000000000000'::uuid, NULL, NULL);
  IF v_json ->> 'code' IS DISTINCT FROM 'not_allowed' THEN
    problems := problems || format('the civil use-old-site call answered %s for an unknown actor, expected not_allowed', v_json ->> 'code');
  END IF;
  IF public._old_site_norm_text('  Foo' || E' ' || '  Bar ') IS DISTINCT FROM 'foo bar' OR public._old_site_norm_text(' N/A ') IS NOT NULL THEN
    problems := problems || '_old_site_norm_text does not collapse spaces or empty a no-value spelling'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270218100000 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
