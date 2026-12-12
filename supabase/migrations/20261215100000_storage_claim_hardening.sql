-- #2197 + #1856 + #2253 (follow-ups of PR #1533, storage retirement) and the #2193 controls of the functions rewritten here: four SECURITY DEFINER functions of the
-- retirement protocol get CREATE OR REPLACE of their CURRENT bodies with ONLY the edits marked #2197 / #1856 / #2253. Same signatures, same SECURITY DEFINER,
-- same pinned search_path, same service_role-only EXECUTE, same volatility (the claim VOLATILE, the other three STABLE). No table, column, policy or grant changes.
--
--   1. storage_retire_claim (20261019122200)  #2197  PAIR-ATOMIC claim, both purposes. A name is claimable only when this call holds BOTH lock slots of its
--      pair (its own name and its partner name: <k> and <k>.thumb.jpg), and an ORIGINAL is claimed only together with its existing thumbnail (ANY storage.objects
--      row of that name counts, with or without metadata.size). Before, the second half held for retention only and the first half for nobody: a writer saving a
--      reference to the thumbnail alone could not stop the claim of the original.
--                                            #1856  SET statement_timeout TO '5s' (defence in depth, below the writers' 8 s lock_timeout; inert in psql).
--   2. storage_refs_among (20261211100000)    #1856  scan pre-filter (below).
--   3. selfie_retention_eligible (20261019122200) #1856  the same pre-filter on the foreign-arm scan and on the three sound-off scans of the ages CTE.
--   4. storage_retire_stale_claims (20261019121900) #2253  claims whose object is ABSENT first (then claimed_at, bucket_id, name), the limit applied after that
--      ordering, so old stale claims with a live object can no longer starve the recovery of a newer claim whose object is gone.
--
-- SCAN PRE-FILTER (#1856). The scans called storage_ref_candidates() for every reference row of every registry arm (4.4 s for 100 names on production, with
-- the slot locks held). Every scan now adds ONE conjunct before the candidates match: the reference contains a percent sign, OR its last path segment is the
-- last segment of a name being looked up. The segment list is built from the names actually matched (both names of every pair), and tested with the
-- IN-subselect form on an unnested array, never with a plain array-membership test: under a GENERIC plan (the static ages query, from the sixth call on a
-- connection) a membership test over a 2,000-element array is a linear probe per row and was measured SLOWER than no filter at all (4,293 ms against 1,509 ms
-- on production); the subselect form is hashed in either plan mode (147 ms). Proof that the filter only skips rows the function could not match:
--   * a reference containing a percent sign always passes (the full function decides);
--   * a reference without one: storage_ref_candidates emits exactly ONE name, and in all three of its branches (storage URL, movement-documents prefix, bare
--     key) that name is a SUFFIX of the reference, preceded by nothing or by a slash. A suffix that starts at the string start or right after a slash has the
--     same text after its last slash as the whole reference. So name = looked-up name implies last segment of reference = last segment of the name.
-- The match condition itself (bucket and name equality) is unchanged, so results are identical; the sql-arms spec proves it on an adversarial fixture.
-- THE PROOF HOLDS FOR THIS BODY OF public.storage_ref_candidates(text, text) (20261019121900, md5 77a06ad4f08bcb045e64285401a56540; production's live body is the
-- same). This file does not rewrite that function; it pins it read-only in section 0 and section 5. Whoever changes storage_ref_candidates must re-prove the
-- pre-filter first (a replay of this file then fails loudly instead of letting an object that is still referenced look unreferenced).
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 is a predecessor guard: it raises, changing nothing, unless every function is exactly the body of the
-- migration named above (or the body this file writes: a re-run) and storage_ref_candidates is the body the proof above holds for. A DO block at the end re-checks the effect (bodies, volatility, SECURITY DEFINER, proconfig,
-- grants, one marker per edit) and raises, rolling everything back, if anything is off.
-- Restore: docs/runbooks/2026-12-15-storage-claim-hardening-restore.sql (hand-run, never a migration). Proof: scripts/sql-arms/20261215100000-storage-claim-hardening.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_storage_claim_hardening$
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
      RAISE EXCEPTION 'guard_storage_claim_hardening: % is missing or overloaded (nothing changed)', f.fn;
    END IF;
    IF (SELECT md5(prosrc) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace) NOT IN (f.pred, f.fresh) THEN
      RAISE EXCEPTION 'guard_storage_claim_hardening: % is not the body of its predecessor migration or of this file (md5 %): something else changed it, nothing was touched',
        f.fn, (SELECT md5(prosrc) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace);
    END IF;
  END LOOP;
  -- Read-only fifth row: the scan pre-filter's proof (header) holds for exactly this body of storage_ref_candidates, which this file never rewrites.
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'guard_storage_claim_hardening: storage_ref_candidates is missing or overloaded (nothing changed)';
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace) <> '77a06ad4f08bcb045e64285401a56540' THEN
    RAISE EXCEPTION 'guard_storage_claim_hardening: storage_ref_candidates is not the body the scan pre-filter was proved for (md5 %): re-prove the pre-filter before changing it, nothing was touched',
      (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace);
  END IF;
END
$guard_storage_claim_hardening$;

-- ---- 1. storage_refs_among (#1856) ------------------------------------------------------------------------------------------------
-- One scan per arm per batch, now behind the pre-filter above. The thumbnail rules (a hit on <k>.thumb.jpg protects <k> and the reverse) are unchanged.
-- STABLE is fine here: it runs inside the caller's statement, whose snapshot storage_retire_claim takes AFTER its locks.
CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[])
 RETURNS SETOF text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_all text[];
  v_segs text[];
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
  -- #1856: the last path segment of every name looked up (both names of every pair, taken from v_all), for the scan pre-filter below
  SELECT coalesce(array_agg(DISTINCT split_part(n, '/', -1)), ARRAY[]::text[]) INTO v_segs FROM unnest(v_all) AS n;
  FOR r IN SELECT a.tbl, a.col, a.kind, a.bucket FROM public.storage_reference_arms() a LOOP
    IF r.kind = 'array' THEN
      v_sql := format('SELECT x.ref FROM (SELECT unnest(%1$I) AS ref FROM public.%2$I WHERE %1$I IS NOT NULL) x', r.col, r.tbl);
    ELSE
      v_sql := format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', r.col, r.tbl);
    END IF;
    -- #1856: a reference is handed to storage_ref_candidates only when it holds a percent sign or shares its last segment with a name looked up
    EXECUTE format(
      'SELECT array_agg(DISTINCT c.name) FROM (%s) s CROSS JOIN LATERAL public.storage_ref_candidates(s.ref, %L) c WHERE (position(''%%'' IN s.ref) > 0 OR split_part(s.ref, ''/'', -1) IN (SELECT unnest($3))) AND c.bucket_id = $1 AND c.name = ANY ($2)',
      v_sql, r.bucket)
      INTO v_part USING p_bucket, v_all, v_segs;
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

-- ---- 2. selfie_retention_eligible (#1856) -----------------------------------------------------------------------------------------
-- The same pre-filter on the foreign-arm scan and on the sound-off age scan (the three tables, filtered inside one wrapper). STABLE: it reads in the caller's snapshot.
-- The segment list is built from v_match (both names of every pair). Note for readers: never test v_segs with a plain array-membership operator here, see the header.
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
  v_segs    text[];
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
  -- #1856: the last path segment of every name matched (both names of every pair), for the scan pre-filter below
  SELECT coalesce(array_agg(DISTINCT split_part(m, '/', -1)), ARRAY[]::text[]) INTO v_segs FROM unnest(v_match) AS m;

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
    -- #1856: pre-filter, same rule as storage_refs_among
    EXECUTE format(
      'SELECT array_agg(DISTINCT CASE WHEN c.name LIKE ''%%.thumb.jpg'' THEN left(c.name, -10) ELSE c.name END) FROM (%s) s CROSS JOIN LATERAL public.storage_ref_candidates(s.ref, %L) c WHERE (position(''%%'' IN s.ref) > 0 OR split_part(s.ref, ''/'', -1) IN (SELECT unnest($2))) AND c.bucket_id = ''photos'' AND c.name = ANY ($1)',
      v_sql, r.bucket)
      INTO v_part USING v_match, v_segs;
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
        -- #1856: pre-filter over the union of the three tables (a percent sign, or the last segment of a name matched)
        SELECT u.photo_url, u.age FROM (
          SELECT g.photo_url, g.submitted_at AS age FROM public.guard_soundoffs g WHERE g.photo_url IS NOT NULL
          UNION ALL
          SELECT a.photo_url, a.submitted_at FROM public.sa_soundoffs a WHERE a.photo_url IS NOT NULL
          UNION ALL
          SELECT d.photo_url, GREATEST(d.sounded_off_at, d.created_at) FROM public.deployment_soundoffs d WHERE d.photo_url IS NOT NULL
        ) u
         WHERE position('%' IN u.photo_url) > 0 OR split_part(u.photo_url, '/', -1) IN (SELECT unnest(v_segs))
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

-- ---- 3. storage_retire_claim (#2197, #1856) ---------------------------------------------------------------------------------------
-- Pair-atomic for both purposes: every slot of every pair is try-locked (the name's own and its partner's), a name is a candidate only when BOTH are held, and an
-- original is claimed only together with its existing thumbnail (any row of that name). A busy slot delays the pair by one run, never splits it.
CREATE OR REPLACE FUNCTION public.storage_retire_claim(p_bucket text, p_names text[], p_purpose text, p_run_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET statement_timeout TO '5s'
AS $function$
DECLARE
  v_names   text[];
  v_cand    text[];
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

  -- #2197: lock BOTH slots of every pair (the name's own and its partner's: <k> and <k>.thumb.jpg), ascending, so a writer holding either name's slot is seen
  SELECT array_agg(DISTINCT q.s ORDER BY q.s) INTO v_slots
    FROM (SELECT public.storage_ref_lock_slot(p_bucket, n) AS s FROM unnest(v_names) AS n
          UNION
          SELECT public.storage_ref_lock_slot(p_bucket, CASE WHEN n LIKE '%.thumb.jpg' THEN left(n, -10) ELSE n || '.thumb.jpg' END) FROM unnest(v_names) AS n) q;
  FOREACH v_slot IN ARRAY v_slots LOOP
    IF pg_try_advisory_xact_lock(public.storage_ref_lock_ns(), v_slot) THEN
      v_got := array_append(v_got, v_slot);
    END IF;
  END LOOP;

  -- All locks are held now. The statements below are NEW statements, so their READ COMMITTED snapshots postdate every reference a writer
  -- committed before it released a slot. Do not merge them with the lock loop above.
  -- #2197: a name is a candidate only when BOTH slots of its pair are held (pure computation on the held slots, reads no table)
  v_cand := ARRAY(SELECT n FROM unnest(v_names) AS n
                   WHERE public.storage_ref_lock_slot(p_bucket, n) = ANY (v_got)
                     AND public.storage_ref_lock_slot(p_bucket, CASE WHEN n LIKE '%.thumb.jpg' THEN left(n, -10) ELSE n || '.thumb.jpg' END) = ANY (v_got));
  IF p_purpose = 'retention' THEN
    SELECT coalesce(array_agg(e.name), ARRAY[]::text[]) INTO v_ok
      FROM public.selfie_retention_eligible(v_cand, public.selfie_retention_cutoff(now(), 3)) e;
  END IF;
  WITH cand AS (
    SELECT n AS name FROM unnest(v_cand) AS n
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
    -- #2197: all-or-nothing per pair, BOTH purposes: an original is claimed only together with its EXISTING thumbnail. ANY storage.objects row of the
    -- thumbnail's name counts, with or without metadata.size (a row without a size can never enter base, so the original would go alone and leave a
    -- thumbnail with no ledger row; an upload still in flight looks exactly like that). A thumbnail that is not claimed in this call blocks its original.
    SELECT b.name FROM base b
     WHERE b.name NOT LIKE '%.thumb.jpg'
       AND (NOT EXISTS (SELECT 1 FROM storage.objects ot WHERE ot.bucket_id = p_bucket AND ot.name = b.name || '.thumb.jpg')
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

-- ---- 4. storage_retire_stale_claims (#2253) ---------------------------------------------------------------------------------------
-- Recovery sweep input: claims a crashed or failed run left behind ('claimed' for longer than p_min_age), claims whose object is already gone FIRST, then oldest first.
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
   -- #2253: absent objects first (false sorts before true), written exactly like storage_retire_finish (no size test): "absent" means an all-false finish moves it
   ORDER BY (EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = r.bucket_id AND o.name = r.name)), r.claimed_at, r.bucket_id, r.name
   LIMIT GREATEST(1, COALESCE(p_limit, 500));
$function$;

REVOKE ALL ON FUNCTION public.storage_retire_stale_claims(text, text, interval, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_retire_stale_claims(text, text, interval, integer) TO service_role;

-- ---- 5. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_storage_claim_hardening$
DECLARE
  v_claim oid := 'public.storage_retire_claim(text, text[], text, uuid)'::regprocedure;
  v_elig  oid := 'public.selfie_retention_eligible(text[], timestamptz)'::regprocedure;
  v_refs  oid := 'public.storage_refs_among(text, text[])'::regprocedure;
  v_stale oid := 'public.storage_retire_stale_claims(text, text, interval, integer)'::regprocedure;
  f record;
  problems text[] := ARRAY[]::text[];
BEGIN
  FOR f IN SELECT * FROM (VALUES
    (v_claim, 'storage_retire_claim', 'v', ARRAY['search_path=public, pg_temp', 'statement_timeout=5s'], 'f33d63d49c45d2f6cbaf79a26623ace4'),
    (v_elig, 'selfie_retention_eligible', 's', ARRAY['search_path=public, pg_temp'], '4f816b4c1a649690dcf460c8b5905502'),
    (v_refs, 'storage_refs_among', 's', ARRAY['search_path=public, pg_temp'], 'f42ef9cc49ae6b42336d7867d17e25db'),
    (v_stale, 'storage_retire_stale_claims', 's', ARRAY['search_path=public, pg_temp'], '5c739f8f89882bfb89f09d94afa3cd43')
  ) AS t(o, fn, vol, cfg, want_md5) LOOP
    IF (SELECT count(*) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace) <> 1 THEN
      problems := problems || (f.fn || ' has more than one overload')::text;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = f.o AND p.prosecdef AND p.provolatile::text = f.vol AND p.proconfig = f.cfg) THEN
      problems := problems || (f.fn || ' does not have the expected volatility, SECURITY DEFINER and proconfig')::text;
    END IF;
    IF NOT has_function_privilege('service_role', f.o, 'EXECUTE') OR has_function_privilege('anon', f.o, 'EXECUTE') OR has_function_privilege('authenticated', f.o, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = f.o AND x.grantee = 0) THEN
      problems := problems || (f.fn || ' is not EXECUTE-able by service_role only')::text;
    END IF;
    IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = f.o) <> f.want_md5 THEN
      problems := problems || (f.fn || ' prosrc md5 is not the one this file writes')::text;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_claim
                    AND position('END) FROM unnest(v_names) AS n) q' IN p.prosrc) > 0
                    AND position('v_cand := ARRAY(' IN p.prosrc) > 0
                    AND position('selfie_retention_eligible(v_cand,' IN p.prosrc) > 0
                    AND position('SELECT n AS name FROM unnest(v_cand) AS n' IN p.prosrc) > 0
                    AND position('p_purpose <> ''retention''' IN p.prosrc) = 0
                    AND position('ot.metadata' IN p.prosrc) = 0) THEN
    problems := problems || 'storage_retire_claim does not lock and require both slots of a pair, or still limits the pair rule to retention or tests the thumbnail size'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_refs AND position('IN (SELECT unnest($3))' IN p.prosrc) > 0 AND position('USING p_bucket, v_all, v_segs' IN p.prosrc) > 0) THEN
    problems := problems || 'storage_refs_among does not carry the scan pre-filter'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_elig AND position('IN (SELECT unnest($2))' IN p.prosrc) > 0 AND position('USING v_match, v_segs' IN p.prosrc) > 0
                    AND position('IN (SELECT unnest(v_segs))' IN p.prosrc) > 0 AND position('= ANY (v_segs)' IN p.prosrc) = 0) THEN
    problems := problems || 'selfie_retention_eligible does not carry the scan pre-filter in its IN-subselect form on both scans'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_stale
                    AND position('ORDER BY (EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = r.bucket_id AND o.name = r.name)), r.claimed_at, r.bucket_id, r.name' IN p.prosrc) > 0) THEN
    problems := problems || 'storage_retire_stale_claims does not order absent objects first'::text;
  END IF;
  -- the pre-filter's proof still holds: storage_ref_candidates is the one body it was proved for (read-only, never written here)
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'storage_ref_candidates is missing or has more than one overload'::text;
  ELSIF (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace) <> '77a06ad4f08bcb045e64285401a56540' THEN
    problems := problems || 'storage_ref_candidates prosrc md5 is not the body the scan pre-filter was proved for'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'verify_storage_claim_hardening postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_storage_claim_hardening$;
