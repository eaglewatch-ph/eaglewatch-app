-- One stored form for photo and video links: every write of a link column stores the app link /media/<bucket>/<key>.
--
-- normalize_media_link(), trigger a_media_link_normalize, BEFORE INSERT OR UPDATE OF the columns of storage_reference_arms(), except the
-- three tables whose files are served another way (guard_movement_reports, leave_3rd_day_status, ias_records): 24 columns on 19 tables.
--   * INSERT: a value that has an app link form (media_link_canonical) is stored in it.
--   * UPDATE: a new value (or array element) naming the same object as a value already there gets the OLD text back (the same text first,
--     then the first same object), so a full-row save, an old tab or ON CONFLICT DO UPDATE changes nothing. Else the app link form.
--   * any other value stays as sent; array order, length and NULL elements are kept. It never refuses a value.
--   * a transaction that sets eaglewatch.media_link_as_sent to its own txid_current() is left exactly as sent.
-- The name sorts before a_storage_ref_not_retired and the other checks of these tables, so they see the final value.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 raises, changing nothing, unless the function is absent or already holds the
-- body this file writes (a re-run). Section 2 takes every table lock at once without waiting, with retries, so no save queues behind this
-- file and no wait cycle forms. Section 3 re-checks the exact table and column set.
-- Proof: scripts/sql-arms/20270401100400-normalize-media-links.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_normalize_media_link$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'normalize_media_link' AND pronamespace = 'public'::regnamespace AND md5(prosrc) <> '0ade6e0e664fb708131ff1212bb4ef19') THEN
    RAISE EXCEPTION 'guard_normalize_media_link: another normalize_media_link exists, nothing was touched';
  END IF;
END
$guard_normalize_media_link$;

-- ---- 1. normalize_media_link ------------------------------------------------------------------------------------------------------
-- TG_ARGV = (column, kind, bucket) triples from the registry, as for enforce_storage_ref_not_retired.
CREATE OR REPLACE FUNCTION public.normalize_media_link()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_new   jsonb;
  v_old   jsonb;
  v_set   jsonb := '{}'::jsonb;
  v_col   text;
  v_kind  text;
  v_bkt   text;
  v_n     jsonb;
  v_o     jsonb;
  v_news  jsonb;
  v_olds  jsonb;
  v_out   jsonb;
  i       integer;
BEGIN
  IF current_setting('eaglewatch.media_link_as_sent', true) = txid_current()::text THEN
    RETURN NEW;
  END IF;
  v_new := to_jsonb(NEW);
  IF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
  END IF;
  FOR i IN 0 .. (TG_NARGS / 3) - 1 LOOP
    v_col := TG_ARGV[i * 3];
    v_kind := TG_ARGV[i * 3 + 1];
    v_bkt := TG_ARGV[i * 3 + 2];
    v_n := v_new -> v_col;
    v_o := v_old -> v_col;
    CONTINUE WHEN v_n IS NOT DISTINCT FROM v_o;
    -- a scalar column is handled as a list of one
    IF v_kind = 'scalar' AND jsonb_typeof(v_n) = 'string' THEN
      v_news := jsonb_build_array(v_n);
      v_olds := jsonb_build_array(v_o);
    ELSIF v_kind = 'array' AND jsonb_typeof(v_n) = 'array' THEN
      v_news := v_n;
      v_olds := CASE WHEN jsonb_typeof(v_o) = 'array' THEN v_o ELSE '[]'::jsonb END;
    ELSE
      CONTINUE;
    END IF;
    SELECT jsonb_agg(
             CASE WHEN m.link IS NULL THEN e.v
                  ELSE coalesce(
                    (SELECT o.v FROM jsonb_array_elements(v_olds) WITH ORDINALITY AS o(v, n)
                      WHERE public.media_link_canonical(o.v #>> '{}', v_bkt) = m.link
                      ORDER BY (o.v = e.v) DESC, o.n LIMIT 1),
                    to_jsonb(m.link))
             END ORDER BY e.n)
      INTO v_out
      FROM jsonb_array_elements(v_news) WITH ORDINALITY AS e(v, n)
     CROSS JOIN LATERAL (
       SELECT public.media_link_canonical(CASE WHEN jsonb_typeof(e.v) = 'string' THEN e.v #>> '{}' END, v_bkt) AS link OFFSET 0
     ) AS m;
    -- NULL for an empty list: nothing to change
    IF v_out IS DISTINCT FROM v_news AND v_out IS NOT NULL THEN
      v_set := v_set || jsonb_build_object(v_col, CASE WHEN v_kind = 'scalar' THEN v_out -> 0 ELSE v_out END);
    END IF;
  END LOOP;
  IF v_set <> '{}'::jsonb THEN
    NEW := jsonb_populate_record(NEW, v_set);   -- only the named columns change
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.normalize_media_link() FROM PUBLIC, anon, authenticated;

-- ---- 2. attach it to the registry tables ------------------------------------------------------------------------------------------
DO $attach_normalize_media_link$
DECLARE
  c_skip constant text[] := ARRAY['guard_movement_reports', 'leave_3rd_day_status', 'ias_records'];
  v_tables text;
  r record;
BEGIN
  SELECT string_agg(format('public.%I', t.tbl), ', ' ORDER BY t.tbl) INTO v_tables
    FROM (SELECT DISTINCT a.tbl FROM public.storage_reference_arms() a WHERE a.tbl <> ALL (c_skip)) t;
  FOR attempt IN 1..50 LOOP
    BEGIN
      EXECUTE 'LOCK TABLE ' || v_tables || ' IN SHARE ROW EXCLUSIVE MODE NOWAIT';
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- leaving the sub-block gives back the locks it did take
      IF attempt = 50 THEN
        RAISE EXCEPTION '% normalize_media_link problem(s): the tables are busy, nothing changed, run it again', 1;
      END IF;
    END;
    PERFORM pg_sleep(0.1);
  END LOOP;
  FOR r IN
    SELECT a.tbl,
           string_agg(quote_ident(a.col), ', ' ORDER BY a.col) AS cols,
           string_agg(format('%L, %L, %L', a.col, a.kind, a.bucket), ', ' ORDER BY a.col) AS args
      FROM public.storage_reference_arms() a
     WHERE a.tbl <> ALL (c_skip)
     GROUP BY a.tbl
     ORDER BY a.tbl
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER a_media_link_normalize BEFORE INSERT OR UPDATE OF %s ON public.%I FOR EACH ROW EXECUTE FUNCTION public.normalize_media_link(%s)',
      r.cols, r.tbl, r.args);
  END LOOP;
END
$attach_normalize_media_link$;

-- ---- 3. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_normalize_media_link$
DECLARE
  v_fn oid := 'public.normalize_media_link()'::regprocedure;
  c_want constant text[] := ARRAY[
    'augmentation_reports.photo_urls', 'dar_entries.photo_urls', 'deployment_soundoffs.photo_url', 'detachment_shift_change_requests.proof_url',
    'detachments.photo_url', 'employees.photo_url', 'guard_requests.proof_ticket_url', 'guard_requests.request_letter_url',
    'guard_soundoffs.photo_url', 'guard_uirs.photo_url', 'guard_uirs.photo_urls', 'idof_entries.attachment_url', 'idof_entries.photo_urls',
    'inspection_answers.photo_url', 'sa_accessibility_reports.photo_url', 'sa_critical_incidents.cctv_form_url',
    'sa_critical_incidents.photo_urls', 'sa_critical_incidents.video_urls', 'sa_inspections_det.photo_url',
    'sa_inspections_planet_sports_det.photo_url', 'sa_inspections_planet_sports_sp.photo_url', 'sa_inspections_sp.photo_url',
    'sa_other_activities.photo_url', 'sa_soundoffs.photo_url'];
  v_got text[];
  v_bad text;
  problems text[] := ARRAY[]::text[];
BEGIN
  SELECT array_agg(c.relname || '.' || a.attname ORDER BY (c.relname || '.' || a.attname) COLLATE "C") INTO v_got
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (t.tgattr::int2[])
   WHERE t.tgfoid = v_fn;
  IF v_got IS DISTINCT FROM (SELECT array_agg(w ORDER BY w COLLATE "C") FROM unnest(c_want) w) THEN
    problems := problems || format('the triggers cover %s', v_got);
  END IF;
  -- BEFORE, row level, INSERT and UPDATE (tgtype 23), enabled, and ahead of the writer check on the same table
  SELECT string_agg(t.tgrelid::regclass::text, ', ') INTO v_bad
    FROM pg_trigger t
   WHERE t.tgfoid = v_fn
     AND (t.tgname <> 'a_media_link_normalize' OR t.tgtype <> 23 OR t.tgenabled <> 'O'
          OR NOT EXISTS (SELECT 1 FROM pg_trigger s WHERE s.tgrelid = t.tgrelid AND s.tgname = 'a_storage_ref_not_retired'
                            AND t.tgname::text COLLATE "C" < s.tgname::text COLLATE "C"));
  IF v_bad IS NOT NULL THEN
    problems := problems || format('wrong trigger shape or order on %s', v_bad);
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_fn) <> '0ade6e0e664fb708131ff1212bb4ef19'
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'normalize_media_link is not the SECURITY DEFINER body this file writes with its pinned search_path'::text;
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
    problems := problems || 'normalize_media_link is EXECUTE-able by a session role'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% normalize_media_link problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_normalize_media_link$;
