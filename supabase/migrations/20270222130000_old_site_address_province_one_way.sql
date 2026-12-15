-- 20270222130000_old_site_address_province_one_way.sql
--
-- "Old site differences", address rows: the app's province no longer keeps an unchanged address listed, and a barangay number written twice on the app side counts once.
--
-- WHY (issue 209). 20270222120100 reads the app's street, barangay, city and province as one pile of words and lists an address unless one side's words sit inside the other's. Two unchanged
-- addresses were still listed:
--   1. The province. App street "12 Sample St", city "Testville", province "Samplia" against old site "12 Sample St Brgy X", "Testville". The old site has no province field, so "samplia" is
--      a word the old site can never hold, and the old site's "brgy x" is not in the app: neither side sits inside the other, so the row is listed although only the old site added words.
--   2. A barangay number repeated. App street "Brgy 176 Sample St" with the barangay "176" against old site "Brgy 176 Sample St Purok 2": the app holds 176 twice, the old site once, and a
--      number counts as often as it occurs, so the row is listed.
-- The owner's rule stands: a subset of words in either direction counts as the same address, and a blank app address stays listed. When in doubt the row is listed (a spurious row costs HR a
-- glance, a hidden real change leaves a wrong old-site record).
--
-- WHAT. public.accessibility_old_site_differences_list(uuid, text, integer, integer) is restated from 20270222120100 with the address branch's word building and its listing and supersede
-- tests changed; everything else is unchanged (columns, codes, ordering, paging, counts, no_rows / bad_field / not_allowed rows, SECURITY DEFINER, search_path '', the addr_snap prefilter and
-- the latest-run pin, REVOKE / GRANT for the service role only).
--   * Tagged words, built once per side. Each cell (the old site's street and city; the app's street, barangay, city and province) is normalised as before, split in order, and the previous
--     word is looked up inside the same cell only. A number straight after a barangay word (brgy, bgy, brg, bry, brngy, barangay), or after one filler word (no, num, number, blg) that follows
--     one, becomes the tag b:N; so does the first word of the app's barangay cell when it is a number, or the number after one filler word that opens that cell (No. 5). Each distinct b:N counts ONCE per side. Any other number counts as often as it
--     occurs, any other word once. A barangay number is so never matched by a lot, house or zone number (App "Lot 5" + barangay "5" against old "Lot 6 Brgy 5" stays listed).
--     If exactly one side holds no b: tag at all AND names no barangay word (brgy ...), the other side's b:N is read as the plain number N (the old site's bare "Sample St 5" against the app's
--     barangay "5" stays the same address). A side that names a barangay without a numbered tag (a barangay word, or for the app any word in its barangay cell) keeps the other side's b:N apart from its plain numbers (App "Brgy 5 Sample St" + barangay "5"
--     against old "Lot 5 Brgy North Sample St" stays listed, and so in the other direction and for a newer run's words).
--   * The province only matches next to the app's city. CORE = the app's street, barangay and city words (built from those cells alone), FULL = CORE plus the province's words, CITY = the
--     city cell's own words, OLD = the old site's. Same address when OLD sits inside CORE, or (CORE (not empty) sits inside OLD, unless the city cells conflict, then FULL sits inside OLD), or (CITY not empty, CITY sits inside OLD and OLD sits inside
--     FULL). Listed when OLD is not empty and (FULL is empty or the addresses are not the same). A province written in the old site's city cell next to the app's own city is so the same
--     address, while an app city named differently from the old site's, or an app city named like its province, stays listed. A province-only app address has no city to compare: listed.
--     The CORE-inside-OLD test ignores the province only while the two city cells do not each hold a word the other lacks (App "12 Testville St" + city "Testville City" + province against old
--     "12 Testville St" + city "Otherton City": a street word hides no changed city); then the province counts again (FULL inside OLD, as in 20270222120100). An app address without a province
--     (CORE and FULL equal) is so judged exactly as in 20270222120100.
--     With a province and conflicting city cells, neither the CORE-inside-OLD test nor the city test hides the row (only OLD inside CORE does): the street or the old city holding the app's city or
--     province name stays listed.
--   * The newer-run test uses the same rule with the newer run's words in place of OLD, still only when the newer words and FULL are not empty.
--   * The prefilter stays sound: a row whose street and city are equal after normalising has old cells that are the app's street and city cells, so its OLD words (with the same tags: the
--     look-back is per cell and the cells are the same) sit inside CORE (a number counted as often as in CORE's cells, a b:N tag once, every other word once). If the old side holds no b:
--     tag the app side's b:N come from its barangay cell alone and are read plain, which only adds plain numbers to CORE. So such a row is never listed and skips the word computation.
--   * No helper function runs per row: the words are computed inline, once per side, from one pass over the cells.
--   Documented limits (still listed, as before): glued or mixed tokens (Brgy176, 5A against 5-A, 05 against 5, Brgy IV against 4), barrio / bo, a province typed into the app's city or street
--   cell, and a second number of the app's barangay cell that is repeated in the street (Zone 15 written in both).
--   A province-only app address against an old-site city of that name was hidden by 20270222120100 and is listed now (the app has no street or city to compare).
--   The file stays plain ASCII: every invisible character comes from chr(), and no backslash-u escape is written.
--
-- ROLLBACK. Re-run the CREATE OR REPLACE of the list function from 20270222120100. No data to undo.

-- Precondition: the list in place must be the body 20270222120100 wrote (checked by its md5). Applied on any other body this file would silently replace later work with its own copy of 20270222120100's
-- text; refusing here makes that stop with nothing changed. Every replay passes (20270222120100 sorts earlier).
-- replay-ok: a body check on the function an earlier file wrote, no target rows
DO $pre$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = to_regprocedure('public.accessibility_old_site_differences_list(uuid, text, integer, integer)')
                    AND md5(p.prosrc) = '6f1eea73b66dc56ef6e0903641073d43') THEN
    RAISE EXCEPTION '20270222130000 precondition: the old-site differences list in place is not the body 20270222120100 wrote; apply that file first or re-derive this one from the live body';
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
  -- barangay words (the abbreviations the old site and the guards use) and the filler words allowed between one and its number
  v_brgy    text[] := ARRAY['brgy', 'bgy', 'brg', 'bry', 'brngy', 'barangay'];
  v_fill    text[] := ARRAY['no', 'num', 'number', 'blg'];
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
    -- address: the app's street, barangay, city and province against the old site's street and city (20270222130000). Each side's words are built ONCE: every cell is normalised and split in order,
    -- and a number straight after a barangay word (or after one filler word that follows it; the app's barangay cell may also open with it) becomes the tag b:N, counted once per side. Any other
    -- number counts as often as it occurs, any other word once. CORE = the app's street, barangay and city words; FULL = CORE plus the province's; CITY = the city cell's own words. Same address when
    -- the old words sit inside CORE, or CORE (not empty) sits inside the old words, or the app's city words sit inside the old words and the old words sit inside FULL (the province only counts
    -- next to the city). If exactly one side holds no b: tag, the other side's b:N read as the plain number N. The import never writes an existing guard's street or city
    SELECT sn.employee_id, sn.full_name, sn.guard_code, sn.detachment_id, sn.user_id, sn.linked_user_ids, sn.e_contact, sn.e_civil, sn.e_street, sn.e_barangay, sn.e_city, sn.export_day,
           'address'::text, 3,
           concat_ws(', ', CASE WHEN sn.e_street !~ v_blank THEN btrim(sn.e_street) END, CASE WHEN sn.e_barangay !~ v_blank THEN btrim(sn.e_barangay) END,
                           CASE WHEN sn.e_city !~ v_blank THEN btrim(sn.e_city) END, CASE WHEN sn.e_province !~ v_blank THEN btrim(sn.e_province) END),
           concat_ws(', ', CASE WHEN public._old_site_norm_text(sn.o_street) IS NOT NULL THEN btrim(sn.o_street) END,
                           CASE WHEN public._old_site_norm_text(sn.o_city) IS NOT NULL THEN btrim(sn.o_city) END),
           sn.export_day
      FROM addr_snap sn
      CROSS JOIN LATERAL (
        SELECT COALESCE(array_agg(t.tok ORDER BY t.tok COLLATE "C") FILTER (WHERE t.rn = 1 OR t.tok ~ '^[0-9]+$'), '{}'::text[]) AS ow,
               COALESCE(array_agg(t.tok ORDER BY t.tok COLLATE "C") FILTER (WHERE t.cell = 2 AND (t.ry = 1 OR t.tok ~ '^[0-9]+$')), '{}'::text[]) AS oy,
               COALESCE(bool_or(t.tok LIKE 'b:%'), false) AS ob,
               COALESCE(bool_or(t.tok = ANY (v_brgy)), false) AS oh
          FROM (SELECT q.cell, q.tok, row_number() OVER (PARTITION BY q.tok) AS rn, row_number() OVER (PARTITION BY q.tok, q.cell) AS ry
                  FROM (SELECT k.cell, CASE WHEN k.w ~ '^[0-9]+$' AND (k.pw = ANY (v_brgy) OR (k.pw = ANY (v_fill) AND k.ppw = ANY (v_brgy))) THEN 'b:' || k.w ELSE k.w END AS tok
                          FROM (SELECT p.cell, z.w, lag(z.w) OVER cw AS pw, lag(z.w, 2) OVER cw AS ppw
                                  FROM unnest(ARRAY[sn.o_street, sn.o_city]) WITH ORDINALITY AS p(part, cell)
                                  CROSS JOIN LATERAL (SELECT lower(btrim(regexp_replace(p.part, v_run, ' ', 'g'), ' ')) AS l) n
                                  CROSS JOIN LATERAL unnest(regexp_split_to_array(CASE WHEN n.l = ANY (v_novalue) THEN NULL ELSE n.l END, '[^[:alnum:]]+')) WITH ORDINALITY AS z(w, i)
                                 WHERE z.w <> ''
                                WINDOW cw AS (PARTITION BY p.cell ORDER BY z.i)) k) q) t
      ) o
      CROSS JOIN LATERAL (
        SELECT COALESCE(array_agg(t.tok ORDER BY t.tok COLLATE "C") FILTER (WHERE t.cell <= 3 AND (t.rc = 1 OR t.isn)), '{}'::text[]) AS core,
               COALESCE(array_agg(t.tok ORDER BY t.tok COLLATE "C") FILTER (WHERE t.rf = 1 OR t.isn), '{}'::text[]) AS fl,
               COALESCE(array_agg(t.tok ORDER BY t.tok COLLATE "C") FILTER (WHERE t.cell = 3 AND (t.ry = 1 OR t.isn)), '{}'::text[]) AS city,
               COALESCE(bool_or(t.tok LIKE 'b:%'), false) AS ab,
               COALESCE(bool_or(t.cell = 2 OR (t.cell <= 3 AND t.tok = ANY (v_brgy))), false) AS ah
          FROM (SELECT q.cell, q.tok, q.tok ~ '^[0-9]+$' AS isn,
                       row_number() OVER (PARTITION BY q.tok) AS rf,
                       row_number() OVER (PARTITION BY q.tok, q.cell <= 3) AS rc,
                       row_number() OVER (PARTITION BY q.tok, q.cell) AS ry
                  FROM (SELECT k.cell, CASE WHEN k.w ~ '^[0-9]+$' AND (k.pw = ANY (v_brgy) OR (k.pw = ANY (v_fill) AND k.ppw = ANY (v_brgy))
                                    OR (k.cell = 2 AND (k.pw IS NULL OR (k.pw = ANY (v_fill) AND k.ppw IS NULL)))) THEN 'b:' || k.w ELSE k.w END AS tok
                          FROM (SELECT p.cell, z.w, lag(z.w) OVER cw AS pw, lag(z.w, 2) OVER cw AS ppw
                                  FROM unnest(ARRAY[sn.e_street, sn.e_barangay, sn.e_city, sn.e_province]) WITH ORDINALITY AS p(part, cell)
                                  CROSS JOIN LATERAL (SELECT lower(btrim(regexp_replace(p.part, v_run, ' ', 'g'), ' ')) AS l) n
                                  CROSS JOIN LATERAL unnest(regexp_split_to_array(CASE WHEN n.l = ANY (v_novalue) THEN NULL ELSE n.l END, '[^[:alnum:]]+')) WITH ORDINALITY AS z(w, i)
                                 WHERE z.w <> ''
                                WINDOW cw AS (PARTITION BY p.cell ORDER BY z.i)) k) q) t
      ) ap
      CROSS JOIN LATERAL (
        -- the bare-number fallback (a b:N read as the plain number N) applies only when the untagged side names no barangay: a side that names one without a numbered tag means its numbers are not the barangay's
        SELECT CASE WHEN o.ob AND NOT ap.ab AND NOT ap.ah THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(o.ow) AS s(e)) ELSE o.ow END AS o2,
               CASE WHEN o.ob AND NOT ap.ab AND NOT ap.ah THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(o.oy) AS s(e)) ELSE o.oy END AS oy2,
               CASE WHEN ap.ab AND NOT o.ob AND NOT o.oh THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(ap.core) AS s(e)) ELSE ap.core END AS c2,
               CASE WHEN ap.ab AND NOT o.ob AND NOT o.oh THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(ap.fl) AS s(e)) ELSE ap.fl END AS f2,
               CASE WHEN ap.ab AND NOT o.ob AND NOT o.oh THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(ap.city) AS s(e)) ELSE ap.city END AS y2
      ) m0
      CROSS JOIN LATERAL (
        -- the two city cells each hold a word the other lacks, and the app's province adds words: a changed city, which a word of the street or the province must not hide (then only the old words inside the app's CORE hide the row)
        SELECT (EXISTS (SELECT 1 FROM unnest(m0.y2) AS a(w) WHERE a.w <> ALL (m0.oy2)) AND EXISTS (SELECT 1 FROM unnest(m0.oy2) AS a(w) WHERE a.w <> ALL (m0.y2)) AND cardinality(m0.f2) > cardinality(m0.c2)) AS cf
      ) m
     WHERE cardinality(o.ow) > 0
       AND (cardinality(ap.fl) = 0
            OR NOT (NOT EXISTS (SELECT 1 FROM unnest(m0.o2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(m0.c2) AS b(w) WHERE b.w = a.w))
                OR (cardinality(m0.c2) > 0 AND NOT EXISTS (SELECT 1 FROM unnest(m0.c2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(m0.o2) AS b(w) WHERE b.w = a.w))
                    AND NOT m.cf)
                OR (cardinality(m0.y2) > 0 AND NOT EXISTS (SELECT 1 FROM unnest(m0.y2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(m0.o2) AS b(w) WHERE b.w = a.w))
                    AND NOT m.cf AND NOT EXISTS (SELECT 1 FROM unnest(m0.o2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(m0.f2) AS b(w) WHERE b.w = a.w)))))
       -- a newer run (open or dead) holds a row whose words are the same address as the app's by the rule above: the import has written that address, the snapshot's is superseded
       AND NOT EXISTS (
         SELECT 1 FROM public.old_site_guard_details x
          CROSS JOIN LATERAL (
            SELECT COALESCE(array_agg(t.tok ORDER BY t.tok COLLATE "C") FILTER (WHERE t.rn = 1 OR t.tok ~ '^[0-9]+$'), '{}'::text[]) AS xw,
                   COALESCE(array_agg(t.tok ORDER BY t.tok COLLATE "C") FILTER (WHERE t.cell = 2 AND (t.ry = 1 OR t.tok ~ '^[0-9]+$')), '{}'::text[]) AS xy,
                   COALESCE(bool_or(t.tok LIKE 'b:%'), false) AS xb,
                   COALESCE(bool_or(t.tok = ANY (v_brgy)), false) AS xh
              FROM (SELECT q.cell, q.tok, row_number() OVER (PARTITION BY q.tok) AS rn, row_number() OVER (PARTITION BY q.tok, q.cell) AS ry
                      FROM (SELECT k.cell, CASE WHEN k.w ~ '^[0-9]+$' AND (k.pw = ANY (v_brgy) OR (k.pw = ANY (v_fill) AND k.ppw = ANY (v_brgy))) THEN 'b:' || k.w ELSE k.w END AS tok
                              FROM (SELECT p.cell, z.w, lag(z.w) OVER cw AS pw, lag(z.w, 2) OVER cw AS ppw
                                      FROM unnest(ARRAY[x.street, x.city]) WITH ORDINALITY AS p(part, cell)
                                      CROSS JOIN LATERAL (SELECT lower(btrim(regexp_replace(p.part, v_run, ' ', 'g'), ' ')) AS l) n
                                      CROSS JOIN LATERAL unnest(regexp_split_to_array(CASE WHEN n.l = ANY (v_novalue) THEN NULL ELSE n.l END, '[^[:alnum:]]+')) WITH ORDINALITY AS z(w, i)
                                     WHERE z.w <> ''
                                    WINDOW cw AS (PARTITION BY p.cell ORDER BY z.i)) k) q) t
          ) xx
          CROSS JOIN LATERAL (
            SELECT CASE WHEN xx.xb AND NOT ap.ab AND NOT ap.ah THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(xx.xw) AS s(e)) ELSE xx.xw END AS o2,
                   CASE WHEN xx.xb AND NOT ap.ab AND NOT ap.ah THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(xx.xy) AS s(e)) ELSE xx.xy END AS oy2,
                   CASE WHEN ap.ab AND NOT xx.xb AND NOT xx.xh THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(ap.core) AS s(e)) ELSE ap.core END AS c2,
                   CASE WHEN ap.ab AND NOT xx.xb AND NOT xx.xh THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(ap.fl) AS s(e)) ELSE ap.fl END AS f2,
                   CASE WHEN ap.ab AND NOT xx.xb AND NOT xx.xh THEN ARRAY(SELECT regexp_replace(s.e, '^b:', '') FROM unnest(ap.city) AS s(e)) ELSE ap.city END AS y2
          ) xm0
          CROSS JOIN LATERAL (
            SELECT (EXISTS (SELECT 1 FROM unnest(xm0.y2) AS a(w) WHERE a.w <> ALL (xm0.oy2)) AND EXISTS (SELECT 1 FROM unnest(xm0.oy2) AS a(w) WHERE a.w <> ALL (xm0.y2)) AND cardinality(xm0.f2) > cardinality(xm0.c2)) AS cf
          ) xm
          WHERE x.employee_id = sn.employee_id AND x.import_run_id > sn.run_id
            -- cheap filter ahead of the word computation (every snapshot row's run_id is the latest run's): older runs' rows are never split into words
            AND x.import_run_id > (SELECT l.run_id FROM latest l)
            AND cardinality(xx.xw) > 0 AND cardinality(ap.fl) > 0
            AND (NOT EXISTS (SELECT 1 FROM unnest(xm0.o2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(xm0.c2) AS b(w) WHERE b.w = a.w))
                 OR (cardinality(xm0.c2) > 0 AND NOT EXISTS (SELECT 1 FROM unnest(xm0.c2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(xm0.o2) AS b(w) WHERE b.w = a.w))
                     AND NOT xm.cf)
                 OR (cardinality(xm0.y2) > 0 AND NOT EXISTS (SELECT 1 FROM unnest(xm0.y2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(xm0.o2) AS b(w) WHERE b.w = a.w))
                     AND NOT xm.cf AND NOT EXISTS (SELECT 1 FROM unnest(xm0.o2) AS a(w) GROUP BY a.w HAVING count(*) > (SELECT count(*) FROM unnest(xm0.f2) AS b(w) WHERE b.w = a.w)))))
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
  'One row per guard and field (contact, civil_status, address) where the newest finished-ok import run''s old-site value differs from the one on file; an address differs unless the old site''s words sit inside the app''s street, barangay and city words, those inside the old site''s, or the app''s city words sit inside the old site''s and the old site''s inside those plus the province (a barangay number counts once per side, any other number as often as it occurs, any other word once). p_field NULL = every field, else one of them (any other value: one bad_field row). Each row carries the whole list''s per-field sizes; a page with no data row is one no_rows row carrying the sizes. Any active admin, paged in SQL (total_count = the filtered list); one not_allowed row otherwise. SECURITY DEFINER, service role only.';

REVOKE ALL ON FUNCTION public.accessibility_old_site_differences_list(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_old_site_differences_list(uuid, text, integer, integer) TO service_role;

-- Postconditions (shape only, accumulated into one report): the replaced list is still DEFINER with search_path '', closed to sessions and open to the service role, it is the new body, and an unknown actor is refused.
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
  IF (SELECT position('v_brgy' in p.prosrc) FROM pg_proc p WHERE p.oid = v_fn::regprocedure) = 0 THEN
    problems := problems || 'the list function is not the province and barangay-number body'::text;
  END IF;
  SELECT * INTO v_row FROM public.accessibility_old_site_differences_list('00000000-0000-0000-0000-000000000000'::uuid, NULL, 10, 0);
  IF v_row.code IS DISTINCT FROM 'not_allowed' THEN
    problems := problems || format('the list answered %s for an unknown actor, expected not_allowed', v_row.code);
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '20270222130000 postcondition: % problem(s) found:%', array_length(problems, 1), chr(10) || '  - ' || array_to_string(problems, chr(10) || '  - ');
  END IF;
END
$verify$;
