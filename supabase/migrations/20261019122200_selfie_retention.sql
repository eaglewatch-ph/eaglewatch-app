-- supabase/migrations/20261019122200_selfie_retention.sql
--
-- PR #1533, part C: 3-YEAR SELFIE RETENTION (plan docs/superpowers/plans/2026-10-19-storage-retirement-a-b-c.md, section C + rev 3.1).
-- A sound-off selfie is removed from storage when the PHOTO ITSELF is over 3 years old. The record, its times and GPS stay, photo_url stays,
-- and the row gets photo_lost_at + photo_lost_reason = 'retention' ("Photo removed after 3 years" in the app); nothing reads as tampering.
-- Builds on part R (20261019121900: the retirement ledger, the claim, the writer barrier, the marker-forgery trigger, the photo_lost_*
-- columns) and part B (thumbnails <k>.thumb.jpg, <k> = the FULL original object name). Apply AFTER R and B; the retention cron stays OFF until
-- the owner flips its registry row after reading selfie_retention_preview().
--
-- AGE. An object may be retired only when GREATEST(its storage created_at, updated_at, the age timestamp of EVERY sound-off row that
-- references it) < cutoff. Object timestamps are never OLDER than the real photo (the 2026-06-15 migration copies carry the copy date; the
-- recompress job only moved updated_at later), so they only delay a removal, never hasten one; row timestamps add caution (a guard can backdate
-- guard_soundoffs.submitted_at, which is why a row timestamp alone could never be the evidence). Soft-deleted / voided rows still count.
--   guard_soundoffs      submitted_at                          (deleted_at rows count)
--   sa_soundoffs         submitted_at                          (deleted_at rows count; the 48 h correction bound is far below the 7-day margin)
--   deployment_soundoffs GREATEST(sounded_off_at, created_at)  (voided_at rows count)
-- A thumbnail follows its original: when the original exists the ORIGINAL's object timestamps judge the pair (a backfilled thumbnail is newer
-- than the photo it was made from and must not outlive it); when the original is already gone the thumbnail's own timestamps judge it.
-- A reference from ANY non-sound-off registry arm (UIR, movements, IAS, inspections, employees, ...) protects the object. A reference that
-- names the THUMBNAIL (<k>.thumb.jpg) protects the pair exactly like one naming <k> (the same on the sound-off age path); selfie_retention_mark() stamps such a sound-off row too.
-- (storage_refs_among, R's orphan rule, is NARROWER: a reference naming only the thumbnail protects that thumbnail, not its original. Retention is
-- deliberately stricter because a sound-off row is the evidence the photo ever existed.)
--
-- CUTOFF. selfie_retention_cutoff(p_now, p_years) is a pure function: ((p_now AT TIME ZONE 'Asia/Manila') - (GREATEST(p_years, 3) years + 7 days))
-- AT TIME ZONE 'Asia/Manila' - the Manila calendar anniversary (29 Feb - 3 y = 28 Feb), independent of the session TimeZone, 3 years is a floor,
-- the 7-day margin exceeds the +-48 h correction bound. The read paths call it with LEAST(p_now, now()) so a test seam can never move the cutoff
-- into the future; storage_retire_claim (no p_now) uses now().
--
-- RACES are R's: the claim re-checks eligibility UNDER the slot locks (the same statement order as the orphan purpose), and from the claim on
-- every NEW reference to the object degrades (sound-offs: photo_lost_reason 'retired_before_save') or is refused EW410 (documents), service
-- role included. A timestamp edit after the claim cannot make a photo younger. selfie_retention_mark() is idempotent and only ever runs as
-- the service role (the marker-forgery trigger admits service_role and an absent claim, never an authenticated actor).
--
-- DTR / PAYROLL: the marker UPDATE touches only photo_lost_at / photo_lost_reason. trg_snapshot_guard_soundoff_pre_update snapshots only on
-- type/shift/detachment_id/hours_rendered changes, trg_rederive_dtr_after_update's WHEN list excludes the photo columns, and
-- enforce_sa_soundoff_provenance is UPDATE OF submitted_at, sa_id, submitted_by, created_by_correction_id. The sql-arms spec asserts all of it.
--
-- Replay-safe: CREATE OR REPLACE / IF NOT EXISTS / ON CONFLICT DO NOTHING; on a from-zero replay every table and storage.objects is empty.

-- ---- 1. the folders ---------------------------------------------------------------------------------------------------------------
-- Where selfies live: the three writers' folders and the legacy flat `soundoffs/`.
CREATE OR REPLACE FUNCTION public.retention_folders()
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$ SELECT ARRAY['guard-soundoffs/', 'sa-soundoffs/', 'deployment-soundoffs/', 'soundoffs/']::text[] $function$;

-- ---- 2. the cutoff (pure) ---------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.selfie_retention_cutoff(p_now timestamptz, p_years integer)
 RETURNS timestamptz
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT ((p_now AT TIME ZONE 'Asia/Manila') - make_interval(years => GREATEST(p_years, 3), days => 7)) AT TIME ZONE 'Asia/Manila'
$function$;

-- ---- 3. age indexes (unmarked rows with a photo: what the preview, the marking and the age scan read) -----------------------------
CREATE INDEX IF NOT EXISTS guard_soundoffs_retention_age_idx
  ON public.guard_soundoffs (submitted_at) WHERE photo_url IS NOT NULL AND photo_lost_at IS NULL;
CREATE INDEX IF NOT EXISTS sa_soundoffs_retention_age_idx
  ON public.sa_soundoffs (submitted_at) WHERE photo_url IS NOT NULL AND photo_lost_at IS NULL;
CREATE INDEX IF NOT EXISTS deployment_soundoffs_retention_age_idx
  ON public.deployment_soundoffs ((GREATEST(sounded_off_at, created_at))) WHERE photo_url IS NOT NULL AND photo_lost_at IS NULL;

-- ---- 4. the predicate -------------------------------------------------------------------------------------------------------------
-- Which of these object names (photos bucket) may be retired at p_cutoff, and how old are they (newest_age)? Used by the read-only
-- pre-filter AND by storage_retire_claim under the locks. STABLE: it reads in the caller's statement snapshot.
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

-- Read-only pre-filter for the cron: originals in the retention folders whose OWN timestamps are past the cutoff, plus any retention-folder
-- thumbnail whose original is gone (a strand from an earlier run, so it is collected; a thumbnail whose original has a retention ledger row is
-- collected whatever its own age, R12-B1), judged in chunks by the predicate above, in name order,
-- until p_limit are found. The claim re-decides everything under the locks.
CREATE OR REPLACE FUNCTION public.selfie_retention_candidates(p_limit integer DEFAULT 2000, p_years integer DEFAULT 3, p_now timestamptz DEFAULT now())
 RETURNS TABLE(name text, size_bytes bigint, folder text, newest_age timestamptz)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cutoff timestamptz := public.selfie_retention_cutoff(LEAST(coalesce(p_now, now()), now()), p_years);
  v_limit  integer := LEAST(GREATEST(coalesce(p_limit, 2000), 1), 1000000);
  v_seed   text[];
  v_last   text := '';
  v_found  integer := 0;
  v_n      integer;
BEGIN
  LOOP
    SELECT array_agg(s.name ORDER BY s.name) INTO v_seed
      FROM (
        SELECT o.name FROM storage.objects o
         WHERE o.bucket_id = 'photos' AND o.metadata->>'size' IS NOT NULL AND o.name > v_last
           AND (o.name NOT LIKE '%.thumb.jpg'
                -- a thumbnail is listed only when its original is gone (the claim's thumb branch accepts exactly those): otherwise it travels with its original
                OR NOT EXISTS (SELECT 1 FROM storage.objects ob WHERE ob.bucket_id = 'photos' AND ob.name = left(o.name, -10)))
           AND (o.name LIKE 'guard-soundoffs/%' OR o.name LIKE 'sa-soundoffs/%' OR o.name LIKE 'deployment-soundoffs/%' OR o.name LIKE 'soundoffs/%')
           AND (GREATEST(o.created_at, o.updated_at) < v_cutoff
                -- R12-B1: a late thumbnail of an original that retention already claimed / removed is collected at once (its own timestamps are fresh)
                OR (o.name LIKE '%.thumb.jpg' AND EXISTS (SELECT 1 FROM public.storage_retirements sr
                      WHERE sr.bucket_id = 'photos' AND sr.name = left(o.name, -10) AND sr.purpose = 'retention')))
         ORDER BY o.name
         LIMIT 1000
      ) s;
    EXIT WHEN v_seed IS NULL;
    v_last := v_seed[cardinality(v_seed)];
    RETURN QUERY
      SELECT e.name, (o.metadata->>'size')::bigint, split_part(e.name, '/', 1), e.newest_age
        FROM public.selfie_retention_eligible(v_seed, v_cutoff) e
        JOIN storage.objects o ON o.bucket_id = 'photos' AND o.name = e.name
       ORDER BY e.name
       LIMIT v_limit - v_found;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_found := v_found + v_n;
    EXIT WHEN v_found >= v_limit;
  END LOOP;
END;
$function$;

-- ---- 5. the claim: plug the retention predicate in -------------------------------------------------------------------------------
-- storage_retire_claim as in 20261019121900 with ONE addition: purpose 'retention' (photos bucket only) is eligible when
-- selfie_retention_eligible says so, evaluated by its own statement AFTER the slot locks, instead of the orphan rule (8-day grace + not
-- referenced by any arm), and an original is claimed only together with its existing thumbnail (all-or-nothing per pair). The orphan branch is unchanged. Grants, SET, VOLATILE, the thumbnail rule (F5) and the re-claim rule (F4) as before.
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

-- ---- 6. marking (idempotent) ------------------------------------------------------------------------------------------------------
-- For every retention row in state 'removed': stamp photo_lost_at = now(), photo_lost_reason = 'retention' on every sound-off row that
-- references it (raw or percent-decoded) and is not stamped yet, then move the ledger row to 'marked'. An ORIGINAL <k> stamps rows naming <k> or
-- <k>.thumb.jpg (the pair goes together); a THUMBNAIL row stamps only rows naming that thumbnail itself (a standalone thumbnail whose original
-- is gone), never rows naming its original, whose own ledger row decides them. p_run_id NULL = every removed retention row (the recovery
-- sweep); a run id = only that run's. Re-running it changes nothing; a row stamped by an earlier cleanup keeps its original stamp.
-- Returns {"retirements": n, "soundoffs": m}.
CREATE OR REPLACE FUNCTION public.selfie_retention_mark(p_run_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_orig  text[];
  v_thumb text[];
  v_omatch text[];
  v_g integer := 0;
  v_s integer := 0;
  v_d integer := 0;
  v_n integer := 0;
BEGIN
  SELECT coalesce(array_agg(x.name) FILTER (WHERE x.name NOT LIKE '%.thumb.jpg'), ARRAY[]::text[]),
         coalesce(array_agg(x.name) FILTER (WHERE x.name LIKE '%.thumb.jpg'), ARRAY[]::text[])
    INTO v_orig, v_thumb
    FROM (SELECT r.name FROM public.storage_retirements r
           WHERE r.purpose = 'retention' AND r.state = 'removed' AND r.bucket_id = 'photos'
             AND (p_run_id IS NULL OR r.run_id = p_run_id)
           ORDER BY r.name FOR UPDATE) x;
  IF cardinality(v_orig) + cardinality(v_thumb) > 0 THEN
    -- a row naming a retired original OR its thumbnail <k>.thumb.jpg is stamped (the pair goes together); a retired thumbnail's own name stamps too,
    -- but its ORIGINAL's name does not (the original may still be only claimed)
    SELECT array_agg(DISTINCT m) INTO v_omatch FROM (SELECT unnest(v_orig) AS m UNION SELECT o || '.thumb.jpg' FROM unnest(v_orig) AS o UNION SELECT unnest(v_thumb)) q;
    UPDATE public.guard_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_g = ROW_COUNT;
    UPDATE public.sa_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_s = ROW_COUNT;
    UPDATE public.deployment_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_d = ROW_COUNT;
  END IF;
  UPDATE public.storage_retirements r SET state = 'marked', marked_at = now()
   WHERE r.bucket_id = 'photos' AND r.purpose = 'retention' AND r.state = 'removed' AND r.name = ANY (v_orig || v_thumb);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('retirements', v_n, 'soundoffs', v_g + v_s + v_d);
END;
$function$;

-- ---- 7. the owner's preview -------------------------------------------------------------------------------------------------------
-- What the cron WOULD remove if switched on now, plus the facts that explain a surprising number. Read-only.
CREATE OR REPLACE FUNCTION public.selfie_retention_preview()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cutoff timestamptz := public.selfie_retention_cutoff(now(), 3);
  v_rows jsonb;
  v_eligible jsonb;
  v_year jsonb;
  v_folder jsonb;
  v_foreign jsonb := '{}'::jsonb;
  v_outside jsonb;
  v_missing integer;
  v_in jsonb;
  v_ledger jsonb;
  r record;
  v_sql text;
  v_cnt integer;
BEGIN
  SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) INTO v_rows FROM public.selfie_retention_candidates(1000000, 3, now()) c;
  SELECT jsonb_build_object('count', count(*), 'bytes', coalesce(sum(size_bytes), 0)) INTO v_eligible
    FROM jsonb_to_recordset(v_rows) AS p(name text, size_bytes bigint, folder text, newest_age timestamptz);
  SELECT coalesce(jsonb_agg(jsonb_build_object('year', y, 'count', c, 'bytes', b) ORDER BY y), '[]'::jsonb) INTO v_year
    FROM (SELECT extract(year FROM newest_age AT TIME ZONE 'Asia/Manila')::int AS y, count(*) AS c, sum(size_bytes) AS b FROM jsonb_to_recordset(v_rows) AS p(name text, size_bytes bigint, folder text, newest_age timestamptz) GROUP BY 1) s;
  SELECT coalesce(jsonb_agg(jsonb_build_object('folder', f, 'count', c, 'bytes', b) ORDER BY f), '[]'::jsonb) INTO v_folder
    FROM (SELECT folder AS f, count(*) AS c, sum(size_bytes) AS b FROM jsonb_to_recordset(v_rows) AS p(name text, size_bytes bigint, folder text, newest_age timestamptz) GROUP BY 1) s;

  -- references from the other registry arms into the retention folders: each one protects its object, so a high number explains a low count
  FOR r IN SELECT a.tbl, a.col, a.kind, a.bucket FROM public.storage_reference_arms() a
            WHERE a.tbl NOT IN ('guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs')
  LOOP
    IF r.kind = 'array' THEN
      v_sql := format('SELECT x.ref FROM (SELECT unnest(%1$I) AS ref FROM public.%2$I WHERE %1$I IS NOT NULL) x', r.col, r.tbl);
    ELSE
      v_sql := format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', r.col, r.tbl);
    END IF;
    EXECUTE format(
      'SELECT count(*) FROM (%s) s WHERE EXISTS (SELECT 1 FROM public.storage_ref_candidates(s.ref, %L) c WHERE c.bucket_id = ''photos'' AND EXISTS (SELECT 1 FROM unnest(public.retention_folders()) f WHERE left(c.name, length(f)) = f))',
      v_sql, r.bucket) INTO v_cnt;
    IF v_cnt > 0 THEN
      v_foreign := v_foreign || jsonb_build_object(r.tbl || '.' || r.col, v_cnt);
    END IF;
  END LOOP;

  -- sound-off photo references OUTSIDE the retention folders (never removed by this cron), by top-level folder
  SELECT coalesce(jsonb_agg(jsonb_build_object('folder', f, 'count', c) ORDER BY c DESC, f), '[]'::jsonb) INTO v_outside
    FROM (
      SELECT split_part(p.name, '/', 1) AS f, count(*) AS c
        FROM (
          SELECT photo_url FROM public.guard_soundoffs WHERE photo_url IS NOT NULL
          UNION ALL SELECT photo_url FROM public.sa_soundoffs WHERE photo_url IS NOT NULL
          UNION ALL SELECT photo_url FROM public.deployment_soundoffs WHERE photo_url IS NOT NULL
        ) u
       CROSS JOIN LATERAL (SELECT c2.name FROM public.storage_ref_candidates(u.photo_url, 'photos') c2 WHERE c2.bucket_id = 'photos' LIMIT 1) p
       WHERE NOT EXISTS (SELECT 1 FROM unnest(public.retention_folders()) f2 WHERE left(p.name, length(f2)) = f2)
       GROUP BY 1
    ) s;

  -- unmarked sound-off rows whose photo is not in storage at all (nothing to retire; shown so the owner knows)
  SELECT count(*) INTO v_missing
    FROM (
      SELECT photo_url FROM public.guard_soundoffs WHERE photo_url IS NOT NULL AND photo_lost_at IS NULL
      UNION ALL SELECT photo_url FROM public.sa_soundoffs WHERE photo_url IS NOT NULL AND photo_lost_at IS NULL
      UNION ALL SELECT photo_url FROM public.deployment_soundoffs WHERE photo_url IS NOT NULL AND photo_lost_at IS NULL
    ) u
   WHERE NOT EXISTS (SELECT 1 FROM public.storage_ref_candidates(u.photo_url, 'photos') c
                      JOIN storage.objects o ON o.bucket_id = c.bucket_id AND o.name = c.name);

  SELECT jsonb_build_object('objects', count(*), 'bytes', coalesce(sum((o.metadata->>'size')::bigint), 0),
                            'oldest_object_at', min(GREATEST(o.created_at, o.updated_at)))
    INTO v_in
    FROM storage.objects o
   WHERE o.bucket_id = 'photos' AND o.metadata->>'size' IS NOT NULL
     AND EXISTS (SELECT 1 FROM unnest(public.retention_folders()) f WHERE left(o.name, length(f)) = f);

  SELECT coalesce(jsonb_object_agg(k, c), '{}'::jsonb) INTO v_ledger
    FROM (SELECT purpose || '.' || state AS k, count(*) AS c FROM public.storage_retirements GROUP BY 1) s;

  RETURN jsonb_build_object(
    'cutoff', v_cutoff,
    'eligible', v_eligible,
    'eligible_by_year', v_year,
    'eligible_by_folder', v_folder,
    'foreign_references', v_foreign,
    'outside_folders', v_outside,
    'missing_objects', v_missing,
    'objects_in_folders', v_in,
    'ledger', v_ledger
  );
END;
$function$;

-- ---- 8. grants: service_role only ------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.retention_folders() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.selfie_retention_cutoff(timestamptz, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.selfie_retention_eligible(text[], timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.selfie_retention_candidates(integer, integer, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_retire_claim(text, text[], text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.selfie_retention_mark(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.selfie_retention_preview() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_folders() TO service_role;
GRANT EXECUTE ON FUNCTION public.selfie_retention_cutoff(timestamptz, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.selfie_retention_eligible(text[], timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.selfie_retention_candidates(integer, integer, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_retire_claim(text, text[], text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.selfie_retention_mark(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.selfie_retention_preview() TO service_role;

-- ---- 9. the switch (seeded OFF) and the batch cap ---------------------------------------------------------------------------------
-- The cron reads this row with a STRICT check (`reg && reg.enabled === true`): a missing row, a null or a false does nothing. The owner flips
-- it in Settings -> Notifications ONLY after reading selfie_retention_preview(). enabled is deliberately NOT updated on conflict.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'storage.selfie_retention', 'Remove sound-off selfies after 3 years',
   'Nightly job that deletes the selfie FILE of sound-offs whose photo is over 3 years old; the record, times and location stay and the photo shows as removed. OFF until the owner has read the preview (selfie_retention_preview()) and switches it on. Sends no notifications.',
   'Data & Storage', 'low', false, false, ARRAY['in_app']::text[], false, '[{"t":"owner"}]'::jsonb, false, '2026-10-19')
ON CONFLICT (source, key) DO NOTHING;

-- Names removed per nightly run (1..2000; the cron clamps anything else).
INSERT INTO public.app_settings (key, value) VALUES ('storage.selfie_retention.batch_cap', '500')
ON CONFLICT (key) DO NOTHING;

-- ---- 10. postcondition ------------------------------------------------------------------------------------------------------------
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.retention_folders()', 'public.selfie_retention_cutoff(timestamptz,integer)', 'public.selfie_retention_eligible(text[],timestamptz)',
    'public.selfie_retention_candidates(integer,integer,timestamptz)', 'public.selfie_retention_mark(uuid)', 'public.selfie_retention_preview()',
    'public.storage_retire_claim(text,text[],text,uuid)'
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE') THEN
      problems := array_append(problems, f || ' is executable by a session role');
    END IF;
    IF NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      problems := array_append(problems, f || ' is not executable by service_role');
    END IF;
  END LOOP;
  IF (SELECT provolatile FROM pg_proc WHERE oid = 'public.storage_retire_claim(text,text[],text,uuid)'::regprocedure) <> 'v' THEN
    problems := array_append(problems, 'storage_retire_claim must stay VOLATILE');
  END IF;
  IF position('selfie_retention_eligible' IN (SELECT prosrc FROM pg_proc WHERE oid = 'public.storage_retire_claim(text,text[],text,uuid)'::regprocedure)) = 0 THEN
    problems := array_append(problems, 'storage_retire_claim does not carry the retention predicate');
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'selfie_retention postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$post$;
