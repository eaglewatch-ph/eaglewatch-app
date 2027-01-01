-- One stored form for photo and video links: the writer check reads a link as the object it names.
--
-- enforce_storage_ref_not_retired (from 20261019121900) changes in two places, and nowhere else:
--   * a value, or an array element, that names the same object as a value already in that column of the row is not a new reference: no lock,
--     no lookup, no marker, no refusal. The same text counts as before.
--   * a new value that has an app link form (media_link_canonical) is locked and looked up for that ONE object. Any other value is checked
--     for every name of storage_ref_candidates, as before. The claim side (storage_refs_among, storage_ref_candidates) is unchanged.
-- Locks first, then the lookup as a separate statement, as before.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 raises, changing nothing, unless the function is the body of 20261019121900 or
-- the body this file writes (a re-run). The triggers are not touched.
-- Proof: scripts/sql-arms/20270401100300-reference-check-same-object.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_reference_same_object$
DECLARE
  v_md5 text;
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'enforce_storage_ref_not_retired' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'guard_reference_same_object: enforce_storage_ref_not_retired is missing or overloaded (nothing changed)';
  END IF;
  SELECT md5(prosrc) INTO v_md5 FROM pg_proc WHERE proname = 'enforce_storage_ref_not_retired' AND pronamespace = 'public'::regnamespace;
  IF v_md5 NOT IN ('7c1b949c781b6ab02bde531b9a5b4205', 'd6e5bcc8bc13165f344bad97940e036f') THEN
    RAISE EXCEPTION 'guard_reference_same_object: enforce_storage_ref_not_retired is not the body of its predecessor or of this file (md5 %), nothing was touched', v_md5;
  END IF;
END
$guard_reference_same_object$;

-- ---- 1. enforce_storage_ref_not_retired -------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_storage_ref_not_retired()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_new   jsonb := to_jsonb(NEW);
  v_old   jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  v_refs  text[] := ARRAY[]::text[];
  v_bks   text[] := ARRAY[]::text[];
  v_part  text[];
  v_col   text;
  v_kind  text;
  v_bkt   text;
  v_n     jsonb;
  v_o     jsonb;
  v_cb    text[];
  v_cn    text[];
  v_slot  integer;
  v_links text[] := ARRAY[]::text[];   -- the app link form of each entry of v_refs, NULL when it has none
  v_plinks text[];
  v_olds  text[];
  v_link  text;
  v_hit   record;
  i       integer;
BEGIN
  FOR i IN 0 .. (TG_NARGS / 3) - 1 LOOP
    v_col := TG_ARGV[i * 3];
    v_kind := TG_ARGV[i * 3 + 1];
    v_bkt := TG_ARGV[i * 3 + 2];
    v_n := v_new -> v_col;
    CONTINUE WHEN v_n IS NULL OR jsonb_typeof(v_n) = 'null';
    v_o := v_old -> v_col;
    IF v_kind = 'scalar' THEN
      -- only a NEW reference does any work: an edit that keeps the old photo (the same text, or the same object written another way),
      -- a marker UPDATE, a timestamp-only edit do none
      IF jsonb_typeof(v_n) = 'string' AND v_n IS DISTINCT FROM v_o THEN
        v_link := public.media_link_canonical(v_new ->> v_col, v_bkt);
        IF NOT coalesce(v_link = public.media_link_canonical(v_old ->> v_col, v_bkt), false) THEN
          v_refs := array_append(v_refs, v_new ->> v_col);
          v_bks := array_append(v_bks, v_bkt);
          v_links := array_append(v_links, v_link);
        END IF;
      END IF;
    ELSIF jsonb_typeof(v_n) = 'array' AND v_n IS DISTINCT FROM v_o THEN
      v_olds := ARRAY[]::text[];
      IF jsonb_typeof(v_o) = 'array' THEN
        SELECT coalesce(array_agg(public.media_link_canonical(o, v_bkt)), ARRAY[]::text[]) INTO v_olds
          FROM jsonb_array_elements_text(v_o) AS o;
      END IF;
      SELECT coalesce(array_agg(e), ARRAY[]::text[]), coalesce(array_agg(m.link), ARRAY[]::text[]) INTO v_part, v_plinks
        FROM jsonb_array_elements_text(v_n) AS e
       CROSS JOIN LATERAL (SELECT public.media_link_canonical(e, v_bkt) AS link OFFSET 0) AS m   -- OFFSET 0: read each once
       WHERE e IS NOT NULL AND NOT coalesce(jsonb_typeof(v_o) = 'array' AND v_o ? e, false)
         AND NOT coalesce(m.link = ANY (v_olds), false);
      IF cardinality(v_part) > 0 THEN
        v_refs := v_refs || v_part;
        v_links := v_links || v_plinks;
        v_bks := v_bks || array_fill(v_bkt, ARRAY[cardinality(v_part)]);
      END IF;
    END IF;
  END LOOP;
  IF cardinality(v_refs) = 0 THEN
    RETURN NEW;
  END IF;

  -- A value with an app link form is judged for the ONE object it opens; any other value for every name it could be read as.
  SELECT array_agg(c.bucket_id), array_agg(c.name) INTO v_cb, v_cn
    FROM unnest(v_refs, v_bks, v_links) AS u(ref, bk, link)
   CROSS JOIN LATERAL (
     SELECT split_part(u.link, '/', 3) AS bucket_id, substr(u.link, length('/media/' || split_part(u.link, '/', 3) || '/') + 1) AS name
      WHERE u.link IS NOT NULL
     UNION ALL
     SELECT s.bucket_id, s.name FROM public.storage_ref_candidates(u.ref, u.bk) AS s WHERE u.link IS NULL
   ) AS c;
  IF v_cn IS NULL THEN
    RETURN NEW;
  END IF;

  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'storage_ref_isolation' USING ERRCODE = 'EW411',
      DETAIL = 'Saving a storage reference needs a READ COMMITTED transaction.';
  END IF;

  -- Shared slot locks, each DISTINCT slot once, ascending (a claim try-locks, so no wait cycle exists). The lock statements and the
  -- lookup below are SEPARATE statements: the lookup must take its snapshot after the locks are held.
  FOR v_slot IN
    SELECT DISTINCT public.storage_ref_lock_slot(u.b, u.n) AS s FROM unnest(v_cb, v_cn) AS u(b, n) ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock_shared(public.storage_ref_lock_ns(), v_slot);
  END LOOP;

  SELECT r.bucket_id, r.name INTO v_hit
    FROM public.storage_retirements r
    JOIN unnest(v_cb, v_cn) AS u(b, n) ON r.bucket_id = u.b AND r.name = u.n
   LIMIT 1;
  IF FOUND THEN
    IF TG_TABLE_NAME IN ('guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs') THEN
      -- F2: a sound-off degrades, it never refuses (the time / DTR record must land). enforce_soundoff_retention_marker admits it.
      NEW.photo_lost_at := now();
      NEW.photo_lost_reason := 'retired_before_save';
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'storage_ref_retired' USING ERRCODE = 'EW410',
      DETAIL = format('%s/%s', v_hit.bucket_id, v_hit.name);
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.enforce_storage_ref_not_retired() FROM PUBLIC, anon, authenticated;

-- ---- 2. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_reference_same_object$
DECLARE
  v_fn oid := 'public.enforce_storage_ref_not_retired()'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_fn) <> 'd6e5bcc8bc13165f344bad97940e036f' THEN
    problems := problems || 'enforce_storage_ref_not_retired prosrc md5 is not the one this file writes'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.provolatile = 'v'
                    AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'enforce_storage_ref_not_retired is not a VOLATILE SECURITY DEFINER function with its pinned search_path'::text;
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
    problems := problems || 'enforce_storage_ref_not_retired is EXECUTE-able by a session role'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% reference_same_object problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_reference_same_object$;
