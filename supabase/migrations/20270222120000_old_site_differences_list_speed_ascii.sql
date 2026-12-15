-- 20270222120000_old_site_differences_list_speed_ascii.sql
--
-- RE-SHIPPED as pure ASCII. 20270219100300_old_site_differences_list_speed.sql (PR 197) never reached the live database: its
-- regex classes held the literal invisible characters U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000
-- and backslash-u escapes, and its blank-word lists the literal en and em dashes; the apply tooling could neither byte-compare
-- such a file nor show it for a go (a backslash-u escape is decoded on the way, so the bytes differ).
-- This file is that migration with every such character written as a regex hex escape (backslash x plus four hex digits;
-- Postgres ARE reads any number of hex digits as one character) and U&'\2013' / U&'\2014' for the dashes; every statement is
-- otherwise unchanged, so the result is the same.
-- 20270219100300 stays in the folder untouched and is never applied live: a fresh local or CI database runs both, and
-- this file (CREATE OR REPLACE, same body) leaves it exactly as 20270219100300 alone would.
--
-- "Old site differences": the list answered nothing on the live data (every call ran into the API's 8 s statement limit and returned HTTP 500). Same answer, computed faster.
--
-- WHY. 20270219100000's address branch called public._old_site_address_words twice for EVERY snapshot row (and once more per newer-run row inside the superseded check). That helper and the two it
-- calls (_old_site_norm_text, _old_site_norm_civil) carry SET search_path = '', so the planner cannot inline any of them: with about 11,400 rows in the newest run that is some 100,000 nested
-- SQL-function calls per load, nearly all spent on rows whose address is the same on both sides and can never be listed.
--
-- WHAT. public.accessibility_old_site_differences_list(uuid, text, integer, integer) is replaced with exactly the 20270219100000 body, except for the address branch's source rows: a new
-- addr_snap CTE (MATERIALIZED, so it runs first) keeps only the snapshot rows whose street or city differs after normalising. Equal keys give equal word sets, which the rule never lists, so
-- the result is unchanged: same columns, codes, counts, order, paging, no_rows / bad_field / not_allowed rows. The keys are computed inline (the same expressions as _old_site_norm_text and
-- _old_site_norm_civil), a row whose cells are byte-equal skips even that, and the words of the remaining rows still come from _old_site_address_words, which is left as it is.
-- DEFINER, search_path '', service role only (the REVOKE / GRANT below repeat 20270219100000's).
--
-- ROLLBACK. Re-run the CREATE OR REPLACE of the list function from 20270219100000. No data to undo.

CREATE OR REPLACE FUNCTION public.accessibility_old_site_differences_list(p_actor uuid, p_field text, p_limit integer DEFAULT NULL, p_offset integer DEFAULT 0)
RETURNS TABLE (
  code text, total_count integer,
  employee_id uuid, guard_name text, guard_code text, detachment_name text,
  field text, app_value text, app_source text, app_source_at timestamptz,
  old_site_value text, old_site_export_day date, will_keep boolean,
  contact_count integer, civil_status_count integer, address_count integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
#variable_conflict use_column
BEGIN
  IF NOT public._aac_actor_is_admin(p_actor) THEN
    code := 'not_allowed'; RETURN NEXT; RETURN;
  END IF;
  IF p_field IS NOT NULL AND p_field NOT IN ('contact', 'civil_status', 'address') THEN
    code := 'bad_field'; RETURN NEXT; RETURN;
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
  addr_snap AS MATERIALIZED (
    -- the address branch only needs the rows whose street or city differs after normalising. A row whose two cells are equal after _old_site_norm_text has the same words on both sides
    -- (the words are a function of those two keys alone), so O = A and the rule below never lists it (O empty: not listed; O = A not empty: O <@ A). Those rows, nearly all of them, skip the word
    -- computation: _old_site_address_words and the _old_site_norm_text / _old_site_norm_civil it calls carry search_path '', so none of them can be inlined, and calling them for every row
    -- (twice, plus once per newer-run row) took longer than the API's 8 s statement limit on the live list. Here the keys are spelled out inline: v.* is _old_site_norm_text's whitespace
    -- collapse and _old_site_norm_civil's trim, the CASE is its lower-casing and no-value list. Cells that are byte-equal skip even that.
    SELECT sn0.*
      FROM snap sn0
      CROSS JOIN LATERAL (SELECT
        regexp_replace(regexp_replace(sn0.o_street, '[ \t\n\r\f\v\x1c-\x1f\x85\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+', ' ', 'g'), '^[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+|[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+$', '', 'g') AS os,
        regexp_replace(regexp_replace(sn0.o_city, '[ \t\n\r\f\v\x1c-\x1f\x85\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+', ' ', 'g'), '^[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+|[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+$', '', 'g') AS oc,
        regexp_replace(regexp_replace(sn0.e_street, '[ \t\n\r\f\v\x1c-\x1f\x85\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+', ' ', 'g'), '^[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+|[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+$', '', 'g') AS es,
        regexp_replace(regexp_replace(sn0.e_city, '[ \t\n\r\f\v\x1c-\x1f\x85\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+', ' ', 'g'), '^[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+|[ \t\n\r\f\v\x001c-\x001f\x0085\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]+$', '', 'g') AS ec) v
     WHERE NOT (CASE WHEN sn0.o_street IS NOT DISTINCT FROM sn0.e_street AND sn0.o_city IS NOT DISTINCT FROM sn0.e_city THEN true
                     ELSE (CASE WHEN lower(v.os) IN ('', 'none', 'nan', 'n/a', 'na', 'n.a.', '-', '--', U&'\2013', U&'\2014', '.', 'null', 'unknown') THEN NULL ELSE lower(v.os) END) IS NOT DISTINCT FROM (CASE WHEN lower(v.es) IN ('', 'none', 'nan', 'n/a', 'na', 'n.a.', '-', '--', U&'\2013', U&'\2014', '.', 'null', 'unknown') THEN NULL ELSE lower(v.es) END)
                      AND (CASE WHEN lower(v.oc) IN ('', 'none', 'nan', 'n/a', 'na', 'n.a.', '-', '--', U&'\2013', U&'\2014', '.', 'null', 'unknown') THEN NULL ELSE lower(v.oc) END) IS NOT DISTINCT FROM (CASE WHEN lower(v.ec) IN ('', 'none', 'nan', 'n/a', 'na', 'n.a.', '-', '--', U&'\2013', U&'\2014', '.', 'null', 'unknown') THEN NULL ELSE lower(v.ec) END) END)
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
       AND NOT (sn.e_civil IS NULL OR sn.e_civil ~ '^[ \t\n\r\f\v\x1c-\x1f\x85\x00a0\x1680\x2000-\x200a\x2028\x2029\x202f\x205f\x3000]*$')
       AND public._old_site_norm_civil(sn.o_civil) IS DISTINCT FROM public._old_site_norm_civil(sn.e_civil)
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            AND public._old_site_civil_readable(x.civil_status)
            AND public._old_site_norm_civil(x.civil_status) IS NOT DISTINCT FROM public._old_site_norm_civil(sn.e_civil))
    UNION ALL
    -- address: street and city read TOGETHER as a set of words (_old_site_address_words); listed only when neither side's words sit inside the other's. The import never writes an existing guard's street or city
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_city, sn.export_day,
           'address'::text, 3,
           concat_ws(', ', NULLIF(btrim(sn.e_street), ''), NULLIF(btrim(sn.e_city), '')),
           concat_ws(', ', CASE WHEN public._old_site_norm_text(sn.o_street) IS NOT NULL THEN btrim(sn.o_street) END,
                           CASE WHEN public._old_site_norm_text(sn.o_city) IS NOT NULL THEN btrim(sn.o_city) END),
           sn.export_day
      FROM addr_snap sn
      CROSS JOIN LATERAL (
        SELECT public._old_site_address_words(sn.o_street, sn.o_city) AS ow, public._old_site_address_words(sn.e_street, sn.e_city) AS aw
      ) w
     WHERE cardinality(w.ow) > 0
       AND (cardinality(w.aw) = 0 OR NOT (w.ow <@ w.aw OR w.aw <@ w.ow))
       -- a newer run (open or dead) holds a row whose words sit inside the app's (or the app's inside it): the import has written that address, the snapshot's is superseded
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          CROSS JOIN LATERAL (SELECT public._old_site_address_words(x.street, x.city) AS xw) xx
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            -- cheap filter ahead of the word helper (every snapshot row's run_id is the latest run's): the helper never runs on older runs' rows
            AND x.import_run_id > (SELECT l.run_id FROM latest l)
            AND cardinality(xx.xw) > 0 AND cardinality(w.aw) > 0
            AND (xx.xw <@ w.aw OR w.aw <@ xx.xw))
  ),
  cnt AS (
    -- the size of each field's list, and of the list the caller asked for (p_field NULL = all three)
    SELECT (count(*) FILTER (WHERE d.fld = 'contact'))::integer AS n_contact,
           (count(*) FILTER (WHERE d.fld = 'civil_status'))::integer AS n_civil,
           (count(*) FILTER (WHERE d.fld = 'address'))::integer AS n_address,
           (count(*) FILTER (WHERE p_field IS NULL OR d.fld = p_field))::integer AS n_total
      FROM diff d
  ),
  paged AS (
    SELECT d.*
      FROM diff d
     WHERE p_field IS NULL OR d.fld = p_field
     ORDER BY d.full_name NULLS LAST, d.guard_code NULLS LAST, d.employee_id, d.ord
     LIMIT (CASE WHEN p_limit IS NULL THEN NULL ELSE GREATEST(p_limit, 0) END) OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  (SELECT 'ok'::text, c.n_total,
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
                    ELSE true END,
         c.n_contact, c.n_civil, c.n_address
    FROM paged p
    CROSS JOIN cnt c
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
   ORDER BY p.full_name NULLS LAST, p.guard_code NULLS LAST, p.employee_id, p.ord)
  UNION ALL
  -- the page holds no data row (an empty field, or an offset past the end): one row that still carries the sizes
  (SELECT 'no_rows'::text, c.n_total,
          NULL::uuid, NULL::text, NULL::text, NULL::text,
          NULL::text, NULL::text, NULL::text, NULL::timestamptz,
          NULL::text, NULL::date, NULL::boolean,
          c.n_contact, c.n_civil, c.n_address
     FROM cnt c
    WHERE NOT EXISTS (SELECT 1 FROM paged));
END
$fn$;

COMMENT ON FUNCTION public.accessibility_old_site_differences_list(uuid, text, integer, integer) IS
  'One row per guard and field (contact, civil_status, address) where the newest finished-ok import run''s old-site value differs from the one on file; an address differs only when neither side''s words (street and city together) sit inside the other''s. p_field NULL = every field, else one of them (any other value: one bad_field row). Each row carries the whole list''s per-field sizes; a page with no data row is one no_rows row carrying the sizes. Any active admin, paged in SQL (total_count = the filtered list); one not_allowed row otherwise. SECURITY DEFINER, service role only.';
COMMENT ON FUNCTION public._old_site_address_words(text, text) IS
  'The sorted distinct words of an old-site street and city in their comparison form (_old_site_norm_text), split on non-alphanumerics; no words give an empty array.';

REVOKE ALL ON FUNCTION public.accessibility_old_site_differences_list(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_old_site_differences_list(uuid, text, integer, integer) TO service_role;

-- Postconditions (shape only, accumulated into one report): the replaced list is still DEFINER with search_path '', closed to sessions and open to the service role, an unknown actor is refused,
-- and the word helper is still there.
-- replay-ok: shape assertions over the function this file wrote, no target rows
DO $verify$
DECLARE
  problems text[] := '{}';
  v_fn     text := 'public.accessibility_old_site_differences_list(uuid, text, integer, integer)';
  v_row    record;
BEGIN
  IF NOT (SELECT p.prosecdef AND p.proconfig = ARRAY['search_path=""']::text[] FROM pg_proc p WHERE p.oid = v_fn::regprocedure) THEN
    problems := problems || 'the list function is not SECURITY DEFINER with search_path ""'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    problems := problems || 'service_role cannot EXECUTE the list function'::text;
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
    problems := problems || 'anon or authenticated can EXECUTE the list function'::text;
  END IF;
  IF to_regprocedure('public._old_site_address_words(text, text)') IS NULL THEN
    problems := problems || 'the address-words helper is missing'::text;
  END IF;
  SELECT * INTO v_row FROM public.accessibility_old_site_differences_list('00000000-0000-0000-0000-000000000000'::uuid, NULL, 10, 0);
  IF v_row.code IS DISTINCT FROM 'not_allowed' THEN
    problems := problems || format('the list answered %s for an unknown actor, expected not_allowed', v_row.code);
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270222120000 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
