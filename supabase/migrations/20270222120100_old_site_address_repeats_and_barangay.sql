-- 20270222120100_old_site_address_repeats_and_barangay.sql
--
-- "Old site differences", address rows: a repeated NUMBER now counts, and the app's barangay and province are read too.
--
-- WHY (issue 183). 20270219100000 reads an address as a SET of words (DISTINCT). Two real differences were hidden by it:
--   1. Repeated numbers. App "Blk 5 Lot 5 Sample Subd" against old site "Blk 5 Lot 6 Sample Subd": the set {5, blk, lot, sample, subd} sits inside {5, 6, blk, lot, sample, subd}, so the changed lot
--      number was taken for "one side only added words" because the 5 already appears elsewhere. Counting a number as often as it occurs makes the app's second 5 a word the old site lacks.
--      Only numbers: counting EVERY repeated word was measured on the live list and would have added about 230 address rows that are one place name written twice (a city named in the street
--      cell and again in the city cell) next to a side that only adds words, the case the owner chose to hide in 20270219100000. Counting only numbers gives about 368 address rows instead of 366
--      together with item 2 (the two changes together add about 5 rows and hide about 3).
--   2. The app's words came only from employees.street and employees.city, but the app also holds employees.barangay and employees.province. An old-site "12 Sample St Brgy X" against an
--      app street "12 Sample St", barangay "Y" was read as "the old site only adds words" (the app's barangay was not in the comparison and not shown). The old site has street and city
--      only (old_site_guard_details), so its side is unchanged.
-- The owner's rule for 20270219100000 stands: a subset in either direction counts as the same address, and a blank app address stays listed.
--
-- WHAT. public.accessibility_old_site_differences_list(uuid, text, integer, integer) is restated from 20270222120000 (the faster list of 20270219100300, re-spelt in plain ASCII; same logic)
-- with these changes only. This file is numbered after 20270222120000 so a replay ends on this body, and it goes live after it:
--   * the address branch computes its words INLINE (no helper call per row): each part in _old_site_norm_text's comparison form, split on non-alphanumerics, a number (all digits) kept as often
--     as it occurs, any other word once. The app's words come from street, barangay, city and province, the old site's from street and city. Both directions are tested as multiset
--     containment (every word occurs on the other side at least as often), in the listing rule and in the "superseded by a newer run" rule. app_value shows the non-blank street, barangay,
--     city and province in that order, leaving out a part that is empty or holds only whitespace (a no-break space is not trimmed by btrim).
--   * the "confirmed by the guard" source of an address row also needs the confirmed barangay to match the one on file (accessibility_address_confirmed stores street, barangay and city).
--   * 20270219100300's prefilter stays: a row whose street and city are equal after normalising is never listed (its old-site words are then the app's street and city words, which sit inside the
--     app's words whatever the barangay and province add), so it skips the word computation.
--   * the whitespace class and the no-value spellings of _old_site_norm_text / _old_site_norm_civil are built once from chr() codes in local variables. The file stays plain ASCII: a literal
--     invisible character (no-break, line-separator, ideographic space) in a migration breaks the byte-for-byte apply check, and a backslash-u escape is decoded by the apply tool's JSON layer.
--     The collapse-then-trim of _old_site_norm_text equals a collapse followed by btrim(' '): after the collapse every run of the class is one plain space.
--   Same signature, columns, codes, counts, order, paging, no_rows / bad_field / not_allowed rows; SECURITY DEFINER, search_path '', service role only (the REVOKE / GRANT below repeat
--   20270219100300's). _old_site_address_words(text, text) is left as it is (the list no longer calls it).
--
-- ROLLBACK. Re-run the CREATE OR REPLACE of the list function from 20270222120000. No data to undo.

-- Precondition: the list in place must already be the faster body (20270219100300 or its plain-ASCII re-ship 20270222120000). Applied live before it, this file would later be overwritten by
-- that file's CREATE OR REPLACE with the older address rule and nothing would notice; refusing here makes an out-of-order apply stop with nothing changed. Every replay passes (both sort earlier).
-- replay-ok: a shape check on the function an earlier file wrote, no target rows
DO $pre$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public.accessibility_old_site_differences_list(uuid, text, integer, integer)')
                    AND position('addr_snap AS MATERIALIZED' in p.prosrc) > 0) THEN
    RAISE EXCEPTION '20270222120100 precondition: the faster old-site differences list (20270222120000) is not in place yet; apply that file first';
  END IF;
END
$pre$;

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
DECLARE
  -- the characters Python's str.strip() removes (_old_site_norm_text's and _old_site_norm_civil's class): space, tab, newline, VT, FF, CR, U+001C-U+001F, U+0085, U+00A0, U+1680,
  -- U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000
  v_class   text := chr(32) || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(28) || chr(29) || chr(30) || chr(31) || chr(133) || chr(160) || chr(5760)
                    || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288);
  v_run     text := '[' || v_class || ']+';
  v_blank   text := '^[' || v_class || ']*$';
  -- the sheet parser's no-value spellings (_old_site_norm_civil); chr(8211) and chr(8212) are the en and em dash
  v_novalue text[] := ARRAY['', 'none', 'nan', 'n/a', 'na', 'n.a.', '-', '--', chr(8211), chr(8212), '.', 'null', 'unknown'];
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
           e.contact_number AS e_contact, e.civil_status AS e_civil, e.street AS e_street, e.city AS e_city, e.barangay AS e_barangay, e.province AS e_province,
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
    -- the address branch only needs the rows whose street or city differs after normalising. A row whose two cells are equal after _old_site_norm_text has old-site words that are the app's
    -- street and city words, which sit inside the app's words (street, barangay, city, province) as a multiset, so the rule below never lists it. Those rows, nearly all of them, skip the word
    -- computation. The keys are _old_site_norm_text spelled out inline: whitespace runs collapsed to one space, trimmed, lower-cased, no-value spellings NULL. Byte-equal cells skip even that.
    SELECT sn0.*
      FROM snap sn0
      CROSS JOIN LATERAL (SELECT
        lower(btrim(regexp_replace(sn0.o_street, v_run, ' ', 'g'), ' ')) AS os,
        lower(btrim(regexp_replace(sn0.o_city, v_run, ' ', 'g'), ' ')) AS oc,
        lower(btrim(regexp_replace(sn0.e_street, v_run, ' ', 'g'), ' ')) AS es,
        lower(btrim(regexp_replace(sn0.e_city, v_run, ' ', 'g'), ' ')) AS ec) v
     WHERE NOT (CASE WHEN sn0.o_street IS NOT DISTINCT FROM sn0.e_street AND sn0.o_city IS NOT DISTINCT FROM sn0.e_city THEN true
                     ELSE (CASE WHEN v.os = ANY (v_novalue) THEN NULL ELSE v.os END) IS NOT DISTINCT FROM (CASE WHEN v.es = ANY (v_novalue) THEN NULL ELSE v.es END)
                      AND (CASE WHEN v.oc = ANY (v_novalue) THEN NULL ELSE v.oc END) IS NOT DISTINCT FROM (CASE WHEN v.ec = ANY (v_novalue) THEN NULL ELSE v.ec END) END)
  ),
  diff AS (
    -- contact number (20270217100200's rule)
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_barangay, sn.e_city, sn.export_day,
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
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_barangay, sn.e_city, sn.export_day,
           'civil_status'::text, 2, sn.e_civil, public._old_site_norm_civil(sn.o_civil),
           sn.civil_next_since
      FROM snap sn
     WHERE public._old_site_civil_readable(sn.o_civil)
       AND NOT (sn.e_civil IS NULL OR sn.e_civil ~ v_blank)
       AND public._old_site_norm_civil(sn.o_civil) IS DISTINCT FROM public._old_site_norm_civil(sn.e_civil)
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            AND public._old_site_civil_readable(x.civil_status)
            AND public._old_site_norm_civil(x.civil_status) IS NOT DISTINCT FROM public._old_site_norm_civil(sn.e_civil))
    UNION ALL
    -- address: the app's street, barangay, city and province against the old site's street and city, each side a sorted list of words (numbers repeated, other words once); listed only when
    -- neither list sits inside the other as a multiset. The import never writes an existing guard's street or city
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_barangay, sn.e_city, sn.export_day,
           'address'::text, 3,
           concat_ws(', ', CASE WHEN sn.e_street !~ v_blank THEN btrim(sn.e_street) END, CASE WHEN sn.e_barangay !~ v_blank THEN btrim(sn.e_barangay) END,
                           CASE WHEN sn.e_city !~ v_blank THEN btrim(sn.e_city) END, CASE WHEN sn.e_province !~ v_blank THEN btrim(sn.e_province) END),
           concat_ws(', ', CASE WHEN public._old_site_norm_text(sn.o_street) IS NOT NULL THEN btrim(sn.o_street) END,
                           CASE WHEN public._old_site_norm_text(sn.o_city) IS NOT NULL THEN btrim(sn.o_city) END),
           sn.export_day
      FROM addr_snap sn
      CROSS JOIN LATERAL (
        SELECT
          (SELECT COALESCE(array_agg(t.w ORDER BY t.w COLLATE "C"), '{}'::text[])
             FROM (SELECT k.w, row_number() OVER (PARTITION BY k.w) AS rn
                     FROM unnest(ARRAY[sn.o_street, sn.o_city]) AS p(part)
                     CROSS JOIN LATERAL (SELECT lower(btrim(regexp_replace(p.part, v_run, ' ', 'g'), ' ')) AS l) n
                     CROSS JOIN LATERAL unnest(regexp_split_to_array(CASE WHEN n.l = ANY (v_novalue) THEN NULL ELSE n.l END, '[^[:alnum:]]+')) AS k(w)
                    WHERE k.w <> '') t
            WHERE t.rn = 1 OR t.w ~ '^[0-9]+$') AS ow,
          (SELECT COALESCE(array_agg(t.w ORDER BY t.w COLLATE "C"), '{}'::text[])
             FROM (SELECT k.w, row_number() OVER (PARTITION BY k.w) AS rn
                     FROM unnest(ARRAY[sn.e_street, sn.e_barangay, sn.e_city, sn.e_province]) AS p(part)
                     CROSS JOIN LATERAL (SELECT lower(btrim(regexp_replace(p.part, v_run, ' ', 'g'), ' ')) AS l) n
                     CROSS JOIN LATERAL unnest(regexp_split_to_array(CASE WHEN n.l = ANY (v_novalue) THEN NULL ELSE n.l END, '[^[:alnum:]]+')) AS k(w)
                    WHERE k.w <> '') t
            WHERE t.rn = 1 OR t.w ~ '^[0-9]+$') AS aw
      ) w
     WHERE cardinality(w.ow) > 0
       AND (cardinality(w.aw) = 0
            OR NOT (-- the old site's words inside the app's
                    NOT EXISTS (SELECT 1 FROM unnest(w.ow) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(w.aw) AS b(w) WHERE b.w = a.w))
                    -- or the app's inside the old site's
                    OR NOT EXISTS (SELECT 1 FROM unnest(w.aw) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(w.ow) AS b(w) WHERE b.w = a.w))))
       -- a newer run (open or dead) holds a row whose words sit inside the app's (or the app's inside it): the import has written that address, the snapshot's is superseded
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          CROSS JOIN LATERAL (
            SELECT (SELECT COALESCE(array_agg(t.w ORDER BY t.w COLLATE "C"), '{}'::text[])
                      FROM (SELECT k.w, row_number() OVER (PARTITION BY k.w) AS rn
                              FROM unnest(ARRAY[x.street, x.city]) AS p(part)
                              CROSS JOIN LATERAL (SELECT lower(btrim(regexp_replace(p.part, v_run, ' ', 'g'), ' ')) AS l) n
                              CROSS JOIN LATERAL unnest(regexp_split_to_array(CASE WHEN n.l = ANY (v_novalue) THEN NULL ELSE n.l END, '[^[:alnum:]]+')) AS k(w)
                             WHERE k.w <> '') t
                     WHERE t.rn = 1 OR t.w ~ '^[0-9]+$') AS xw
          ) xx
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            -- cheap filter ahead of the word computation (every snapshot row's run_id is the latest run's): older runs' rows are never split into words
            AND x.import_run_id > (SELECT l.run_id FROM latest l)
            AND cardinality(xx.xw) > 0 AND cardinality(w.aw) > 0
            AND (NOT EXISTS (SELECT 1 FROM unnest(xx.xw) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(w.aw) AS b(w) WHERE b.w = a.w))
                 OR NOT EXISTS (SELECT 1 FROM unnest(w.aw) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(xx.xw) AS b(w) WHERE b.w = a.w))))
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
      -- the address now on file is the one a supervisor confirmed from the guard's own update: the street, barangay and city it stored (it has no province)
      SELECT ac.confirmed_at
        FROM public.accessibility_address_confirmed ac
       WHERE p.fld = 'address'
         AND ac.employee_id = p.employee_id
         AND ac.source = 'supervisor'
         AND ac.confirmed_at <= clock_timestamp()
         AND public._old_site_norm_text(ac.street) IS NOT DISTINCT FROM public._old_site_norm_text(p.e_street)
         AND public._old_site_norm_text(ac.barangay) IS NOT DISTINCT FROM public._old_site_norm_text(p.e_barangay)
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
  'One row per guard and field (contact, civil_status, address) where the newest finished-ok import run''s old-site value differs from the one on file; an address differs only when neither side''s words sit inside the other''s (the app''s street, barangay, city and province against the old site''s street and city; a number counts as often as it occurs, any other word once). p_field NULL = every field, else one of them (any other value: one bad_field row). Each row carries the whole list''s per-field sizes; a page with no data row is one no_rows row carrying the sizes. Any active admin, paged in SQL (total_count = the filtered list); one not_allowed row otherwise. SECURITY DEFINER, service role only.';

REVOKE ALL ON FUNCTION public.accessibility_old_site_differences_list(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_old_site_differences_list(uuid, text, integer, integer) TO service_role;

-- Postconditions (shape only, accumulated into one report): the replaced list is still DEFINER with search_path '', closed to sessions and open to the service role, and an unknown actor is refused.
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
  SELECT * INTO v_row FROM public.accessibility_old_site_differences_list('00000000-0000-0000-0000-000000000000'::uuid, NULL, 10, 0);
  IF v_row.code IS DISTINCT FROM 'not_allowed' THEN
    problems := problems || format('the list answered %s for an unknown actor, expected not_allowed', v_row.code);
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'20270222120100 postcondition: % problem(s) found:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
