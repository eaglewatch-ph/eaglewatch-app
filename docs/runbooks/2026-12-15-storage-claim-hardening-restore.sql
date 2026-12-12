-- Restore for 20261215100000_storage_claim_hardening.sql (#2197 + #1856 + #2253): puts storage_retire_claim, selfie_retention_eligible, storage_refs_among and
-- storage_retire_stale_claims back to the bodies of 20261019122200 / 20261019122200 / 20261211100000 / 20261019121900, verbatim. A HAND-RUN script for the owner. It is NOT a
-- migration: never applied by the pipeline, `supabase db push` or replay. Run it in the Supabase SQL editor or with plain `psql -f <this file>` as a role that owns the
-- objects (postgres). The script carries its OWN BEGIN ... COMMIT, so it is atomic however it is run: a raised guard or any failed step aborts the transaction, Postgres
-- skips every later statement ("current transaction is aborted") and the final COMMIT then rolls everything back, with or without `-v ON_ERROR_STOP=1` (which only makes
-- psql stop sooner; it is welcome, not needed). Do not add `--single-transaction` (it nests a second BEGIN for nothing). Do NOT run it through apply_migration,
-- `supabase db push` or replay: it is not a migration.
--
-- WHEN TO USE. Only if 20261215100000 must come out. Effect of running it: the claim locks only the slots of the names it is sent and lets an orphan original go without
-- its thumbnail again, the claim loses its 5 s statement_timeout, the arm scans are unfiltered again (about 4 s per orphan claim batch on production), and the stale
-- claim list is ordered by claimed_at alone again (old stale claims with a live object can starve newer ones whose object is gone).
--
-- WHAT IT DOES, in ONE transaction (any failed step, including the final postcondition, rolls everything back):
--   0. REFUSES (raises, changes nothing) unless every function is exactly the body of 20261215100000 or of the migration it replaces (a re-run) (md5 of prosrc).
--      A later migration that redefines them would otherwise be overwritten silently.
--   1. The four functions back to their previous bodies, with the service_role-only grants (the claim loses its statement_timeout setting).
--   2. Re-checks it (bodies, STABLE / VOLATILE, SECURITY DEFINER, proconfig, grants, the #2197 / #1856 / #2253 text gone) and raises if any is off.
-- No data is touched: ledger rows written by the new claim stay as they are.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard_storage_claim_hardening_restore$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('storage_retire_claim', '9e810bfe6105edf4f4d9bb8793b8a757', 'f33d63d49c45d2f6cbaf79a26623ace4'),
    ('selfie_retention_eligible', '73b798ae54ee56994cafb62a48a8916d', '4f816b4c1a649690dcf460c8b5905502'),
    ('storage_refs_among', 'd797f9e932db8b872282339cde7b49c3', 'f42ef9cc49ae6b42336d7867d17e25db'),
    ('storage_retire_stale_claims', '10d175b18e6021d13e166250a7e55953', '5c739f8f89882bfb89f09d94afa3cd43')
  ) AS t(fn, pred, fresh) LOOP
    IF (SELECT count(*) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace) <> 1 THEN
      RAISE EXCEPTION 'guard_storage_claim_hardening_restore: % is missing or overloaded (nothing changed)', f.fn;
    END IF;
    IF (SELECT md5(prosrc) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace) NOT IN (f.pred, f.fresh) THEN
      RAISE EXCEPTION 'guard_storage_claim_hardening_restore: % is not the body of 20261215100000 or of the migration it replaces (md5 %): something else changed it, nothing was touched',
        f.fn, (SELECT md5(prosrc) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace);
    END IF;
  END LOOP;
END
$guard_storage_claim_hardening_restore$;

CREATE OR REPLACE FUNCTION public.storage_retire_claim(p_bucket text, p_names text[], p_purpose text, p_run_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_names   text[];
  v_slots   integer[];
  v_got     integer[] := ARRAY[]::integer[];
  v_slot    integer;
  v_claimed text[];
  v_ok      text[] := ARRAY[]::text[];
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'storage_ref_isolation' USING ERRCODE = 'EW411',
      DETAIL = 'Claiming storage objects needs a READ COMMITTED transaction.';
  END IF;
  IF p_purpose IS DISTINCT FROM 'orphan' AND p_purpose IS DISTINCT FROM 'retention' THEN
    RAISE EXCEPTION 'storage_retire_claim: purpose % is not available', p_purpose USING ERRCODE = '0A000';
  END IF;
  IF p_bucket IS NULL OR p_run_id IS NULL THEN
    RAISE EXCEPTION 'storage_retire_claim: bucket and run id are required' USING ERRCODE = '22023';
  END IF;
  IF p_purpose = 'retention' AND p_bucket <> 'photos' THEN
    RAISE EXCEPTION 'storage_retire_claim: retention claims only the photos bucket' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(array_agg(DISTINCT n), ARRAY[]::text[]) INTO v_names FROM unnest(p_names) AS n WHERE n IS NOT NULL;
  IF cardinality(v_names) = 0 THEN
    RETURN ARRAY[]::text[];
  END IF;
  IF cardinality(v_names) > 100 THEN
    RAISE EXCEPTION 'storage_retire_claim: at most 100 names per call' USING ERRCODE = '54000';
  END IF;

  SELECT array_agg(DISTINCT public.storage_ref_lock_slot(p_bucket, n) ORDER BY public.storage_ref_lock_slot(p_bucket, n)) INTO v_slots
    FROM unnest(v_names) AS n;
  FOREACH v_slot IN ARRAY v_slots LOOP
    IF pg_try_advisory_xact_lock(public.storage_ref_lock_ns(), v_slot) THEN
      v_got := array_append(v_got, v_slot);
    END IF;
  END LOOP;

  -- All locks are held now. The statements below are NEW statements, so their READ COMMITTED snapshots postdate every reference a writer
  -- committed before it released a slot. Do not merge them with the lock loop above.
  IF p_purpose = 'retention' THEN
    SELECT coalesce(array_agg(e.name), ARRAY[]::text[]) INTO v_ok
      FROM public.selfie_retention_eligible(
             ARRAY(SELECT n FROM unnest(v_names) AS n WHERE public.storage_ref_lock_slot(p_bucket, n) = ANY (v_got)),
             public.selfie_retention_cutoff(now(), 3)) e;
  END IF;
  WITH cand AS (
    SELECT n AS name FROM unnest(v_names) AS n WHERE public.storage_ref_lock_slot(p_bucket, n) = ANY (v_got)
  ), refd AS (
    SELECT x AS name FROM public.storage_refs_among(p_bucket, (SELECT array_agg(c.name) FROM cand c)) AS x WHERE p_purpose = 'orphan'
  ), base AS (
    SELECT c.name, o.created_at AS obj_created, sr.state, sr.removed_at
      FROM cand c
      JOIN storage.objects o ON o.bucket_id = p_bucket AND o.name = c.name AND o.metadata->>'size' IS NOT NULL
      LEFT JOIN public.storage_retirements sr ON sr.bucket_id = p_bucket AND sr.name = c.name
     WHERE CASE WHEN p_purpose = 'retention'
                THEN c.name = ANY (v_ok)
                ELSE o.created_at < now() - INTERVAL '8 days' AND NOT EXISTS (SELECT 1 FROM refd WHERE refd.name = c.name)
           END
       AND (sr.name IS NULL OR (sr.state IN ('removed', 'marked') AND o.created_at > sr.removed_at))
  ), base_thumbs AS (
    SELECT b.name FROM base b WHERE b.name LIKE '%.thumb.jpg'
  ), originals AS (
    -- retention is all-or-nothing per pair: an original is claimed only together with its EXISTING thumbnail (R1-B1). The slots are try-locked
    -- one by one, so a busy thumbnail slot would otherwise let the original go alone and strand a public thumbnail no later run lists.
    SELECT b.name FROM base b
     WHERE b.name NOT LIKE '%.thumb.jpg'
       AND (p_purpose <> 'retention'
            OR NOT EXISTS (SELECT 1 FROM storage.objects ot WHERE ot.bucket_id = p_bucket AND ot.name = b.name || '.thumb.jpg' AND ot.metadata->>'size' IS NOT NULL)
            OR b.name || '.thumb.jpg' IN (SELECT bt.name FROM base_thumbs bt))
  ), thumbs AS (
    SELECT b.name FROM base b
     WHERE b.name LIKE '%.thumb.jpg'
       AND (left(b.name, -10) IN (SELECT o.name FROM originals o)
            OR NOT EXISTS (SELECT 1 FROM storage.objects ob WHERE ob.bucket_id = p_bucket AND ob.name = left(b.name, -10)))
  ), ok AS (
    SELECT name FROM originals UNION ALL SELECT name FROM thumbs
  ), ins AS (
    INSERT INTO public.storage_retirements AS sr (bucket_id, name, purpose, state, run_id, claimed_at)
    SELECT p_bucket, ok.name, p_purpose, 'claimed', p_run_id, now() FROM ok
    ON CONFLICT (bucket_id, name) DO UPDATE
      SET purpose = EXCLUDED.purpose, state = 'claimed', run_id = EXCLUDED.run_id, claimed_at = EXCLUDED.claimed_at,
          removed_at = NULL, marked_at = NULL
      WHERE sr.state IN ('removed', 'marked')
    RETURNING sr.name
  )
  SELECT array_agg(ins.name ORDER BY ins.name) INTO v_claimed FROM ins;
  RETURN coalesce(v_claimed, ARRAY[]::text[]);
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_retire_claim(text, text[], text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_retire_claim(text, text[], text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.selfie_retention_eligible(p_names text[], p_cutoff timestamptz)
 RETURNS TABLE(name text, newest_age timestamptz)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_names   text[];
  v_bases   text[];
  v_match   text[];
  v_foreign text[] := ARRAY[]::text[];
  v_part    text[];
  r record;
  v_sql text;
BEGIN
  IF p_cutoff IS NULL THEN
    RETURN;
  END IF;
  SELECT coalesce(array_agg(DISTINCT n), ARRAY[]::text[]) INTO v_names
    FROM unnest(p_names) AS n
   WHERE n IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(public.retention_folders()) AS f WHERE left(n, length(f)) = f);
  IF cardinality(v_names) = 0 THEN
    RETURN;
  END IF;
  SELECT array_agg(DISTINCT CASE WHEN n LIKE '%.thumb.jpg' THEN left(n, -10) ELSE n END) INTO v_bases FROM unnest(v_names) AS n;
  -- what a reference may name to touch these pairs: the original <k> or its thumbnail <k>.thumb.jpg (every hit is folded back to <k> below)
  SELECT array_agg(DISTINCT m) INTO v_match FROM (SELECT unnest(v_bases) AS m UNION SELECT b || '.thumb.jpg' FROM unnest(v_bases) AS b) q;

  -- every non-sound-off registry arm: a reference protects (raw and percent-decoded, like storage_refs_among; a thumbnail through its original, and an original through its thumbnail)
  FOR r IN
    SELECT a.tbl, a.col, a.kind, a.bucket FROM public.storage_reference_arms() a
     WHERE a.tbl NOT IN ('guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs')
  LOOP
    IF r.kind = 'array' THEN
      v_sql := format('SELECT x.ref FROM (SELECT unnest(%1$I) AS ref FROM public.%2$I WHERE %1$I IS NOT NULL) x', r.col, r.tbl);
    ELSE
      v_sql := format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', r.col, r.tbl);
    END IF;
    EXECUTE format(
      'SELECT array_agg(DISTINCT CASE WHEN c.name LIKE ''%%.thumb.jpg'' THEN left(c.name, -10) ELSE c.name END) FROM (%s) s CROSS JOIN LATERAL public.storage_ref_candidates(s.ref, %L) c WHERE c.bucket_id = ''photos'' AND c.name = ANY ($1)',
      v_sql, r.bucket)
      INTO v_part USING v_match;
    IF v_part IS NOT NULL THEN
      v_foreign := v_foreign || v_part;
    END IF;
  END LOOP;

  RETURN QUERY
  WITH n AS (
    SELECT x AS name, CASE WHEN x LIKE '%.thumb.jpg' THEN left(x, -10) ELSE x END AS base FROM unnest(v_names) AS x
  ), ages AS (
    -- the newest age timestamp over EVERY sound-off row referencing the (base) object, trashed/voided rows included; a NULL age protects
    -- (a row naming the thumbnail <k>.thumb.jpg counts for <k>, the pair's base)
    SELECT CASE WHEN c.name LIKE '%.thumb.jpg' THEN left(c.name, -10) ELSE c.name END AS base, max(coalesce(s.age, 'infinity'::timestamptz)) AS age
      FROM (
        SELECT g.photo_url, g.submitted_at AS age FROM public.guard_soundoffs g WHERE g.photo_url IS NOT NULL
        UNION ALL
        SELECT a.photo_url, a.submitted_at FROM public.sa_soundoffs a WHERE a.photo_url IS NOT NULL
        UNION ALL
        SELECT d.photo_url, GREATEST(d.sounded_off_at, d.created_at) FROM public.deployment_soundoffs d WHERE d.photo_url IS NOT NULL
      ) s
     CROSS JOIN LATERAL public.storage_ref_candidates(s.photo_url, 'photos') c
     WHERE c.bucket_id = 'photos' AND c.name = ANY (v_match)
     GROUP BY 1
  )
  SELECT n.name,
         GREATEST(GREATEST(coalesce(bo.created_at, o.created_at), coalesce(bo.updated_at, o.updated_at)), ages.age)
    FROM n
    JOIN storage.objects o ON o.bucket_id = 'photos' AND o.name = n.name AND o.metadata->>'size' IS NOT NULL
    LEFT JOIN storage.objects bo ON n.name <> n.base AND bo.bucket_id = 'photos' AND bo.name = n.base   -- a thumbnail is judged by its original when that exists
    -- R12-B1: a thumbnail whose original already went through retention (ledger row, same object: not an original re-created after removed_at) is
    -- retired with it whatever its own timestamps say: a thumbnail uploaded after the claim (a backfill that downloaded the original before it
    -- was claimed, or an uploader racing the claim) is newer than the cutoff and would otherwise stay public for another 3 years
    LEFT JOIN public.storage_retirements sr ON n.name <> n.base AND sr.bucket_id = 'photos' AND sr.name = n.base AND sr.purpose = 'retention'
      AND (bo.name IS NULL OR bo.created_at <= coalesce(sr.removed_at, sr.claimed_at))
    LEFT JOIN ages ON ages.base = n.base
   WHERE (sr.name IS NOT NULL OR GREATEST(coalesce(bo.created_at, o.created_at), coalesce(bo.updated_at, o.updated_at)) < p_cutoff)
     AND coalesce(ages.age, '-infinity'::timestamptz) < p_cutoff
     AND NOT (n.base = ANY (v_foreign));
END;
$function$;

REVOKE ALL ON FUNCTION public.selfie_retention_eligible(text[], timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.selfie_retention_eligible(text[], timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[])
 RETURNS SETOF text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_all text[];
  v_hit text[] := ARRAY[]::text[];
  v_part text[];
  r record;
  v_sql text;
BEGIN
  SELECT coalesce(array_agg(DISTINCT s.n), ARRAY[]::text[]) INTO v_all
    FROM (SELECT n FROM unnest(p_names) AS n
          UNION SELECT left(n, -10) FROM unnest(p_names) AS n WHERE n LIKE '%.thumb.jpg'
          -- #1870: an original is also looked up under its thumbnail's name, so a reference naming only <k>.thumb.jpg is seen even when <k> is asked about alone
          UNION SELECT n || '.thumb.jpg' FROM unnest(p_names) AS n WHERE n NOT LIKE '%.thumb.jpg') s
   WHERE s.n IS NOT NULL;
  FOR r IN SELECT a.tbl, a.col, a.kind, a.bucket FROM public.storage_reference_arms() a LOOP
    IF r.kind = 'array' THEN
      v_sql := format('SELECT x.ref FROM (SELECT unnest(%1$I) AS ref FROM public.%2$I WHERE %1$I IS NOT NULL) x', r.col, r.tbl);
    ELSE
      v_sql := format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', r.col, r.tbl);
    END IF;
    EXECUTE format(
      'SELECT array_agg(DISTINCT c.name) FROM (%s) s CROSS JOIN LATERAL public.storage_ref_candidates(s.ref, %L) c WHERE c.bucket_id = $1 AND c.name = ANY ($2)',
      v_sql, r.bucket)
      INTO v_part USING p_bucket, v_all;
    IF v_part IS NOT NULL THEN
      v_hit := v_hit || v_part;
    END IF;
  END LOOP;
  RETURN QUERY
    SELECT DISTINCT n FROM unnest(p_names) AS n
     WHERE n = ANY (v_hit) OR (n LIKE '%.thumb.jpg' AND left(n, -10) = ANY (v_hit))
        -- #1870: a hit on <k>.thumb.jpg also protects <k> (the pair is referenced when either name is), so an orphan claim can never delete the
        -- full-size photo of a pair whose registry row names only the thumbnail
        OR (n NOT LIKE '%.thumb.jpg' AND n || '.thumb.jpg' = ANY (v_hit));
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_refs_among(text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_refs_among(text, text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.storage_retire_stale_claims(p_purpose text, p_bucket text DEFAULT NULL, p_min_age interval DEFAULT '10 minutes', p_limit integer DEFAULT 500)
 RETURNS TABLE(bucket_id text, name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT r.bucket_id, r.name
    FROM public.storage_retirements r
   WHERE r.state = 'claimed' AND r.purpose = p_purpose
     AND (p_bucket IS NULL OR r.bucket_id = p_bucket)
     AND r.claimed_at < now() - p_min_age
   ORDER BY r.claimed_at, r.bucket_id, r.name
   LIMIT GREATEST(1, COALESCE(p_limit, 500));
$function$;

REVOKE ALL ON FUNCTION public.storage_retire_stale_claims(text, text, interval, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_retire_stale_claims(text, text, interval, integer) TO service_role;

DO $verify_storage_claim_hardening_restore$
DECLARE
  v_claim oid := 'public.storage_retire_claim(text, text[], text, uuid)'::regprocedure;
  v_elig  oid := 'public.selfie_retention_eligible(text[], timestamptz)'::regprocedure;
  v_refs  oid := 'public.storage_refs_among(text, text[])'::regprocedure;
  v_stale oid := 'public.storage_retire_stale_claims(text, text, interval, integer)'::regprocedure;
  f record;
  problems text[] := ARRAY[]::text[];
BEGIN
  FOR f IN SELECT * FROM (VALUES
    (v_claim, 'storage_retire_claim', 'v', '9e810bfe6105edf4f4d9bb8793b8a757'),
    (v_elig, 'selfie_retention_eligible', 's', '73b798ae54ee56994cafb62a48a8916d'),
    (v_refs, 'storage_refs_among', 's', 'd797f9e932db8b872282339cde7b49c3'),
    (v_stale, 'storage_retire_stale_claims', 's', '10d175b18e6021d13e166250a7e55953')
  ) AS t(o, fn, vol, want_md5) LOOP
    IF (SELECT count(*) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace) <> 1 THEN
      problems := problems || (f.fn || ' has more than one overload')::text;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = f.o AND p.prosecdef AND p.provolatile::text = f.vol AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || (f.fn || ' does not have the expected volatility, SECURITY DEFINER and exactly search_path as proconfig')::text;
    END IF;
    IF NOT has_function_privilege('service_role', f.o, 'EXECUTE') OR has_function_privilege('anon', f.o, 'EXECUTE') OR has_function_privilege('authenticated', f.o, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = f.o AND x.grantee = 0) THEN
      problems := problems || (f.fn || ' is not EXECUTE-able by service_role only')::text;
    END IF;
    IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = f.o) <> f.want_md5 THEN
      problems := problems || (f.fn || ' prosrc md5 is not the one this file writes')::text;
    END IF;
  END LOOP;
  IF (SELECT prosrc FROM pg_proc WHERE oid = v_claim) LIKE '%v_cand%' OR (SELECT prosrc FROM pg_proc WHERE oid = v_refs) LIKE '%v_segs%'
     OR (SELECT prosrc FROM pg_proc WHERE oid = v_elig) LIKE '%v_segs%' OR (SELECT prosrc FROM pg_proc WHERE oid = v_stale) LIKE '%EXISTS (SELECT 1 FROM storage.objects o%' THEN
    problems := problems || 'a restored function still carries the #2197 / #1856 / #2253 text'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'verify_storage_claim_hardening_restore postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_storage_claim_hardening_restore$;

COMMIT;
