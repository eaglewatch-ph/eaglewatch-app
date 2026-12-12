-- supabase/migrations/20261019121900_storage_retirements.sql
--
-- PR #1533, part R: the storage RETIREMENT PROTOCOL. docs/superpowers/plans/2026-10-19-storage-retirement-a-b-c.md
-- (rev 3.1 overrides the R text where they differ). The nightly orphan cleanup used to remove an object after a read-only
-- "nothing references it" query, with nothing stopping a writer from saving a reference to that object between the query and
-- the removal (an offline-queued photo upload landing late; a service-role writer such as recordDeploymentSoundoff). This makes
-- deletion safe against a concurrent writer:
--
--   an object is removed only after a DURABLE CLAIM (storage_retirements row) that was taken under a per-object lock, re-checked
--   "nothing references it" inside that lock, and from then on makes every NEW reference to that object fail (or, for the three
--   sound-off tables, degrade to a "photo lost" marker) - whoever writes it, service role included, forever.
--
-- Pieces
--   storage_retirements          the durable claim ledger (RLS on, no policy, service_role only).
--   storage_reference_arms()     THE registry: every (table, column, scalar|array, default bucket) that can hold a storage
--                                reference = the 46 arms of get_orphan_storage_paths (20261019121500). CI parity:
--                                scripts/lib/orphan-photo-ref-invariant.mjs. The sa_critical_incidents.video_urls arm carries bucket
--                                'videos' (its references are public URLs, which name their own bucket; the bucket only matters for a
--                                bare key). movement-documents references (part A) live in the same columns as `movement-documents/<key>`
--                                and are understood by storage_ref_candidates as RAW-only names.
--   storage_ref_candidates()     reference text -> the (bucket, object name) pairs it can mean: public URL -> raw path + percent-decoded
--                                path; `movement-documents/<k>` -> (movement-documents, k) RAW only; bare key -> raw + decoded.
--   storage_ref_lock_slot()      (bucket, name) -> 0..1023. Advisory locks are taken per SLOT, so one transaction holds at most 1024
--                                of them whatever its batch size (F1).
--   storage_refs_among()         which of a batch of object names are referenced by any registry column (dynamic SQL over the registry,
--                                format %I identifiers; the registry is a constant function nobody can write to). Includes the thumbnail
--                                rule: `<k>.thumb.jpg` is referenced iff `<k>` is.
--   a_storage_ref_not_retired    BEFORE INSERT OR UPDATE OF <registry columns> row trigger on every registry table (attached by the DO
--                                loop below). Named to sort FIRST. For every role (RLS is bypassed by service_role, triggers are not;
--                                only session_replication_role=replica skips them). Only NEW references are processed (scalar: changed;
--                                array: elements not in OLD), so a timestamp-only edit or a marker UPDATE does no work.
--   storage_retire_claim()       the retirer (service_role only): try-lock the slots (never waits, F3), then ONE statement re-checks
--                                eligibility for the batch under the locks, then INSERT 'claimed' rows.
--   storage_retire_finish()      mark claimed rows 'removed' (F8: a failed removal KEEPS the claim; the next run retries the removal).
--   storage_retire_stale_claims()/storage_retire_prune()   recovery sweep + 400-day pruning of 'orphan' rows.
--   enforce_soundoff_retention_marker + photo_lost_reason (+ sa_soundoffs.photo_lost_at)   F2, see below.
--
-- Ordering proof (READ COMMITTED; both interleavings are tested with two real sessions in scripts/sql-arms/20261019121900-*.mjs)
--   writer holds the shared slot lock  -> the claim's try-lock FAILS, the name is skipped this run and retried on the next one;
--   claim holds the exclusive slot lock -> the writer's shared lock waits until the claim commits, THEN its lookup statement starts
--                                          (fresh READ COMMITTED snapshot), sees the claim row -> EW410 (sound-offs: degrade, F2);
--   afterwards the row stays -> a reference after the removal is refused too.
--   A writer or claim in REPEATABLE READ / SERIALIZABLE is refused outright (EW411): a stale snapshot could miss a claim. Both
--   functions are VOLATILE on purpose, and the lock PERFORMs and the lookup SELECT are separate statements, so the lookup always gets
--   a snapshot taken after the lock (a STABLE function, or one statement doing both, would reuse the caller's older snapshot).
--
-- SQLSTATEs: EW410 'storage_ref_retired' (reference to an object that was retired; DETAIL carries bucket/name), EW411
--   'storage_ref_isolation' (not READ COMMITTED). lib/storage/retired-ref-error.ts maps both to fixed user text.
--
-- F2 - the three sound-off tables never refuse (the guard still has to clock in; the DTR row must land): a reference to a retired object
--   keeps the row and photo_url and sets photo_lost_at = now(), photo_lost_reason = 'retired_before_save'. Because that marker is then
--   written from an `authenticated` session, enforce_soundoff_retention_marker (pattern: enforce_sa_soundoff_provenance) refuses any
--   authenticated write of photo_lost_at / photo_lost_reason UNLESS the value is 'retired_before_save' AND a storage_retirements row
--   exists for the row's reference. photo_lost_reason: NULL = legacy (the 2026-10-09 cleanup), 'retention' = part C, 'retired_before_save'.
--
-- THUMBNAIL NAMING (part B, not built yet): the thumbnail of original <k> is named <k>.thumb.jpg, <k> being the FULL original object name
--   (photos/a/b.jpg -> photos/a/b.jpg.thumb.jpg). storage_refs_among and storage_retire_claim strip the 10-character suffix to find the original.
--
-- COVERAGE (F7): "every writer of a registry column". Escalation jsonb snapshots and non-registry tables are outside the barrier; they never
--   protect an object from the orphan query either, so nothing is lost by leaving them out.
--
-- 'retention' purpose rows are accepted by the table (part C) but storage_retire_claim refuses that purpose until C ships its predicate.
--
-- Replay-safe: CREATE ... IF NOT EXISTS / OR REPLACE, DROP TRIGGER IF EXISTS before each CREATE TRIGGER; on a from-zero replay every
-- table is empty and storage.objects is empty.

-- ---- 1. the ledger ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.storage_retirements (
  bucket_id  text        NOT NULL,
  name       text        NOT NULL,
  purpose    text        NOT NULL CHECK (purpose IN ('orphan', 'retention')),
  state      text        NOT NULL CHECK (state IN ('claimed', 'removed', 'marked')),
  run_id     uuid        NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  marked_at  timestamptz,
  PRIMARY KEY (bucket_id, name)
);

COMMENT ON TABLE public.storage_retirements IS
  'Durable claim ledger of the storage retirement protocol (20261019121900). A row means: this object was claimed for removal under a per-object lock; any NEW reference to it is refused (EW410), forever. Rows are kept (orphan rows pruned after 400 days by the orphan cron). service_role only; no session role may touch it.';

CREATE INDEX IF NOT EXISTS storage_retirements_claimed_idx
  ON public.storage_retirements (purpose, claimed_at) WHERE state = 'claimed';

ALTER TABLE public.storage_retirements ENABLE ROW LEVEL SECURITY;   -- no policy: only the service role (BYPASSRLS) and the owner reach it
REVOKE ALL ON public.storage_retirements FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.storage_retirements TO service_role;

-- ---- 2. the registry -------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.storage_reference_arms()
 RETURNS TABLE(tbl text, col text, kind text, bucket text)
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT * FROM (VALUES
    ('guard_soundoffs', 'photo_url', 'scalar', 'photos'),
    ('sa_soundoffs', 'photo_url', 'scalar', 'photos'),
    ('sa_inspections_sp', 'photo_url', 'scalar', 'photos'),
    ('sa_inspections_planet_sports_sp', 'photo_url', 'scalar', 'photos'),
    ('sa_inspections_planet_sports_det', 'photo_url', 'scalar', 'photos'),
    ('sa_inspections_det', 'photo_url', 'scalar', 'photos'),
    ('sa_other_activities', 'photo_url', 'scalar', 'photos'),
    ('sa_accessibility_reports', 'photo_url', 'scalar', 'photos'),
    ('guard_uirs', 'photo_url', 'scalar', 'photos'),
    ('employees', 'photo_url', 'scalar', 'photos'),
    ('detachments', 'photo_url', 'scalar', 'photos'),
    ('detachment_shift_change_requests', 'proof_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'ml_birth_cert_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'pl_marriage_cert_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'ui_explanation_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'ui_ias_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'ui_others_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'vl_proof_ticket_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'awol_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'el_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'sl_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'tl_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'rbtd_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'scr_texted_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'scr_called_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'scr_proof_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'rbtd_texted_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'rbtd_called_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'rbtd_proof_attachment_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'rbtd_guard_explanation_url', 'scalar', 'photos'),
    ('guard_movement_reports', 'rbtd_atd_attachment_url', 'scalar', 'photos'),
    ('leave_3rd_day_status', 'attachment_url', 'scalar', 'photos'),
    ('ias_records', 'guard_explanation_url', 'scalar', 'photos'),
    ('guard_requests', 'proof_ticket_url', 'scalar', 'photos'),
    ('guard_requests', 'request_letter_url', 'scalar', 'photos'),
    ('sa_critical_incidents', 'cctv_form_url', 'scalar', 'photos'),
    ('idof_entries', 'attachment_url', 'scalar', 'photos'),
    ('deployment_soundoffs', 'photo_url', 'scalar', 'photos'),
    ('inspection_answers', 'photo_url', 'scalar', 'photos'),
    ('guard_uirs', 'photo_urls', 'array', 'photos'),
    ('sa_critical_incidents', 'photo_urls', 'array', 'photos'),
    ('sa_critical_incidents', 'video_urls', 'array', 'videos'),
    ('augmentation_reports', 'photo_urls', 'array', 'photos'),
    ('guard_movement_reports', 'photo_urls', 'array', 'photos'),
    ('idof_entries', 'photo_urls', 'array', 'photos'),
    ('dar_entries', 'photo_urls', 'array', 'photos')
  ) AS r(tbl, col, kind, bucket);
$function$;

REVOKE ALL ON FUNCTION public.storage_reference_arms() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_reference_arms() TO service_role;

-- ---- 3. reference text -> (bucket, name) candidates; lock slots ------------------------------------------------------------------
-- A raw path is always a candidate (a URL stored unencoded still matches its object); the percent-decoded path is added when the text
-- holds a '%' (getPublicUrl() writes encodeURI(key); storage.objects.name is the raw key - #1503). `movement-documents/<k>` is the PRIVATE
-- bucket's stored form and is matched RAW only: no decoded lookalike may protect or claim it.
CREATE OR REPLACE FUNCTION public.storage_ref_candidates(p_ref text, p_default_bucket text)
 RETURNS TABLE(bucket_id text, name text)
 LANGUAGE plpgsql
 IMMUTABLE STRICT PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_m text[];
  v_bucket text;
  v_path text;
BEGIN
  v_m := regexp_match(p_ref, '^https?://[^/]+/storage/v1/object/(?:public/)?([^/]+)/(.*)$');
  IF v_m IS NOT NULL THEN
    v_bucket := v_m[1];
    v_path := v_m[2];
  ELSIF p_ref LIKE 'movement-documents/%' THEN
    bucket_id := 'movement-documents';
    name := substr(p_ref, length('movement-documents/') + 1);
    RETURN NEXT;
    RETURN;
  ELSE
    v_bucket := p_default_bucket;
    v_path := p_ref;
  END IF;
  bucket_id := v_bucket;
  name := v_path;
  RETURN NEXT;
  IF position('%' IN v_path) > 0 THEN
    name := public.url_percent_decode(v_path);
    IF name IS DISTINCT FROM v_path THEN
      RETURN NEXT;
    END IF;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_ref_candidates(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_ref_candidates(text, text) TO service_role;

-- F1: at most 1024 advisory locks per transaction. Two-int advisory keys (namespace, slot) never collide with the one-bigint keys other
-- code takes. Collisions between names only over-serialize.
CREATE OR REPLACE FUNCTION public.storage_ref_lock_ns()
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$ SELECT 20261019 $function$;

CREATE OR REPLACE FUNCTION public.storage_ref_lock_slot(p_bucket text, p_name text)
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$ SELECT abs(hashtextextended(p_bucket || '/' || p_name, 1533) % 1024)::integer $function$;

REVOKE ALL ON FUNCTION public.storage_ref_lock_ns() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_ref_lock_slot(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_ref_lock_ns() TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_ref_lock_slot(text, text) TO service_role;

-- ---- 4. which of these object names does a registry column reference? -------------------------------------------------------------
-- One scan per arm per batch. Thumbnail rule: `<k>.thumb.jpg` is referenced iff `<k>` is (a thumbnail is never referenced on its own).
-- STABLE is fine here: it runs inside the caller's statement, whose snapshot storage_retire_claim takes AFTER its locks.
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
          UNION SELECT left(n, -10) FROM unnest(p_names) AS n WHERE n LIKE '%.thumb.jpg') s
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
     WHERE n = ANY (v_hit) OR (n LIKE '%.thumb.jpg' AND left(n, -10) = ANY (v_hit));
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_refs_among(text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_refs_among(text, text[]) TO service_role;

-- ---- 5. F2 columns on the sound-off tables ---------------------------------------------------------------------------------------
ALTER TABLE public.guard_soundoffs      ADD COLUMN IF NOT EXISTS photo_lost_at timestamptz;
ALTER TABLE public.sa_soundoffs         ADD COLUMN IF NOT EXISTS photo_lost_at timestamptz;
ALTER TABLE public.deployment_soundoffs ADD COLUMN IF NOT EXISTS photo_lost_at timestamptz;

ALTER TABLE public.guard_soundoffs      ADD COLUMN IF NOT EXISTS photo_lost_reason text
  CONSTRAINT guard_soundoffs_photo_lost_reason_check CHECK (photo_lost_reason IN ('retention', 'retired_before_save'));
ALTER TABLE public.sa_soundoffs         ADD COLUMN IF NOT EXISTS photo_lost_reason text
  CONSTRAINT sa_soundoffs_photo_lost_reason_check CHECK (photo_lost_reason IN ('retention', 'retired_before_save'));
ALTER TABLE public.deployment_soundoffs ADD COLUMN IF NOT EXISTS photo_lost_reason text
  CONSTRAINT deployment_soundoffs_photo_lost_reason_check CHECK (photo_lost_reason IN ('retention', 'retired_before_save'));

COMMENT ON COLUMN public.sa_soundoffs.photo_lost_at IS
  'When the photo file was removed or never reached storage (see photo_lost_reason). photo_url is kept on the row. Set by the system only.';
COMMENT ON COLUMN public.guard_soundoffs.photo_lost_reason IS
  'Why photo_lost_at is set: NULL = legacy (2026-10-09 cleanup), retention = removed after 3 years, retired_before_save = the object was retired before this row was saved (20261019121900). System-set only.';
COMMENT ON COLUMN public.sa_soundoffs.photo_lost_reason IS
  'Why photo_lost_at is set: NULL = legacy, retention, retired_before_save. System-set only.';
COMMENT ON COLUMN public.deployment_soundoffs.photo_lost_reason IS
  'Why photo_lost_at is set: NULL = legacy, retention, retired_before_save. System-set only.';

-- ---- 6. the writer barrier -------------------------------------------------------------------------------------------------------
-- TG_ARGV = (column, kind, bucket) triples from the registry. SECURITY DEFINER: it reads storage_retirements, which no session role may.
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
      -- only a NEW reference does any work: an edit that keeps the old photo, a marker UPDATE, a timestamp-only edit do none
      IF jsonb_typeof(v_n) = 'string' AND v_n IS DISTINCT FROM v_o THEN
        v_refs := array_append(v_refs, v_new ->> v_col);
        v_bks := array_append(v_bks, v_bkt);
      END IF;
    ELSIF jsonb_typeof(v_n) = 'array' THEN
      SELECT coalesce(array_agg(e), ARRAY[]::text[]) INTO v_part
        FROM jsonb_array_elements_text(v_n) AS e
       WHERE e IS NOT NULL AND NOT coalesce(jsonb_typeof(v_o) = 'array' AND v_o ? e, false);
      IF cardinality(v_part) > 0 THEN
        v_refs := v_refs || v_part;
        v_bks := v_bks || array_fill(v_bkt, ARRAY[cardinality(v_part)]);
      END IF;
    END IF;
  END LOOP;
  IF cardinality(v_refs) = 0 THEN
    RETURN NEW;
  END IF;

  SELECT array_agg(c.bucket_id), array_agg(c.name) INTO v_cb, v_cn
    FROM unnest(v_refs, v_bks) AS u(ref, bk)
   CROSS JOIN LATERAL public.storage_ref_candidates(u.ref, u.bk) AS c;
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

-- Attach it to every registry table, once per table, with that table's registry columns as the UPDATE OF list and as TG_ARGV.
DO $attach$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT a.tbl,
           string_agg(quote_ident(a.col), ', ' ORDER BY a.col) AS cols,
           string_agg(format('%L, %L, %L', a.col, a.kind, a.bucket), ', ' ORDER BY a.col) AS args
      FROM public.storage_reference_arms() a
     GROUP BY a.tbl
     ORDER BY a.tbl
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS a_storage_ref_not_retired ON public.%I', r.tbl);
    EXECUTE format(
      'CREATE TRIGGER a_storage_ref_not_retired BEFORE INSERT OR UPDATE OF %s ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_storage_ref_not_retired(%s)',
      r.cols, r.tbl, r.args);
  END LOOP;
END
$attach$;

-- ---- 7. marker forgery (F2 / part C) ---------------------------------------------------------------------------------------------
-- An `authenticated` session (admins included) may never set or change photo_lost_at / photo_lost_reason, EXCEPT the one value the writer
-- barrier itself stamps in an authenticated write: 'retired_before_save' with a storage_retirements row for the row's reference.
-- Keys on the JWT role claim like enforce_sa_soundoff_provenance; an ABSENT claim (cron, migrations, psql) and service_role pass.
-- SECURITY DEFINER because it reads storage_retirements. Sorts after a_storage_ref_not_retired so it sees the value that trigger set.
CREATE OR REPLACE FUNCTION public.enforce_soundoff_retention_marker()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.photo_lost_at IS NULL AND NEW.photo_lost_reason IS NULL THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.photo_lost_at IS NOT DISTINCT FROM OLD.photo_lost_at
    AND NEW.photo_lost_reason IS NOT DISTINCT FROM OLD.photo_lost_reason THEN
    RETURN NEW;
  END IF;
  IF NEW.photo_lost_reason = 'retired_before_save' AND NEW.photo_lost_at IS NOT NULL AND NEW.photo_url IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM public.storage_ref_candidates(NEW.photo_url, 'photos') AS c
         JOIN public.storage_retirements r ON r.bucket_id = c.bucket_id AND r.name = c.name
     ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'photo_lost_at and photo_lost_reason are set by the system only.' USING ERRCODE = '42501';
END;
$function$;

REVOKE ALL ON FUNCTION public.enforce_soundoff_retention_marker() FROM PUBLIC, anon, authenticated;

DO $marker$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS b_soundoff_retention_marker ON public.%I', t);
    EXECUTE format(
      'CREATE TRIGGER b_soundoff_retention_marker BEFORE INSERT OR UPDATE OF photo_lost_at, photo_lost_reason, photo_url ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_soundoff_retention_marker()',
      t);
  END LOOP;
END
$marker$;

-- ---- 8. the retirer --------------------------------------------------------------------------------------------------------------
-- Claims up to 100 names of one bucket in ONE short transaction. Orphan rule: the object exists, is older than the 8-day grace
-- (get_orphan_storage_paths), and no registry column references it (storage_refs_among). F3: the slot locks are TRY-locks; a name whose
-- slot is held (a writer is saving a reference right now) is skipped this run. F4: a name retired earlier whose object was RE-CREATED after
-- removed_at is eligible again (row goes back to 'claimed' under the new run_id). F5: `<k>.thumb.jpg` is claimed only if `<k>` is claimed
-- in the same call or already absent. F6: refuses non-READ-COMMITTED.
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
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'storage_ref_isolation' USING ERRCODE = 'EW411',
      DETAIL = 'Claiming storage objects needs a READ COMMITTED transaction.';
  END IF;
  IF p_purpose IS DISTINCT FROM 'orphan' THEN
    RAISE EXCEPTION 'storage_retire_claim: purpose % is not available yet', p_purpose USING ERRCODE = '0A000';
  END IF;
  IF p_bucket IS NULL OR p_run_id IS NULL THEN
    RAISE EXCEPTION 'storage_retire_claim: bucket and run id are required' USING ERRCODE = '22023';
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

  -- All locks are held now. The eligibility statement below is a NEW statement, so its READ COMMITTED snapshot postdates every
  -- reference a writer committed before it released a slot. Do not merge it with the lock loop above.
  WITH cand AS (
    SELECT n AS name FROM unnest(v_names) AS n WHERE public.storage_ref_lock_slot(p_bucket, n) = ANY (v_got)
  ), refd AS (
    SELECT x AS name FROM public.storage_refs_among(p_bucket, (SELECT array_agg(c.name) FROM cand c)) AS x
  ), base AS (
    SELECT c.name, o.created_at AS obj_created, sr.state, sr.removed_at
      FROM cand c
      JOIN storage.objects o ON o.bucket_id = p_bucket AND o.name = c.name AND o.metadata->>'size' IS NOT NULL
      LEFT JOIN public.storage_retirements sr ON sr.bucket_id = p_bucket AND sr.name = c.name
     WHERE o.created_at < now() - INTERVAL '8 days'
       AND NOT EXISTS (SELECT 1 FROM refd WHERE refd.name = c.name)
       AND (sr.name IS NULL OR (sr.state IN ('removed', 'marked') AND o.created_at > sr.removed_at))
  ), originals AS (
    SELECT b.name FROM base b WHERE b.name NOT LIKE '%.thumb.jpg'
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

-- F8: a removal that failed while the object still exists KEEPS the claim (state stays 'claimed'; the recovery sweep retries the removal).
-- Removed, or the object is already gone -> 'removed'. Returns how many rows moved to 'removed'.
CREATE OR REPLACE FUNCTION public.storage_retire_finish(p_bucket text, p_names text[], p_removed boolean[])
 RETURNS integer
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.storage_retirements r
     SET state = 'removed', removed_at = now()
    FROM unnest(p_names, p_removed) AS u(n, ok)
   WHERE r.bucket_id = p_bucket AND r.name = u.n AND r.state = 'claimed'
     AND (coalesce(u.ok, false)
          OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = p_bucket AND o.name = u.n));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_retire_finish(text, text[], boolean[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_retire_finish(text, text[], boolean[]) TO service_role;

-- Recovery sweep input: claims a crashed or failed run left behind ('claimed' for longer than p_min_age), oldest first.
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

-- 'orphan' rows are pruned 400 days after removal: past that a reference to a long-gone random name is just a dangling reference, exactly
-- the behaviour before this protocol. 'retention' rows are never pruned.
CREATE OR REPLACE FUNCTION public.storage_retire_prune(p_days integer DEFAULT 400)
 RETURNS integer
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.storage_retirements r
   WHERE r.purpose = 'orphan' AND r.state = 'removed'
     AND r.removed_at < now() - make_interval(days => GREATEST(COALESCE(p_days, 400), 30));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_retire_prune(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_retire_prune(integer) TO service_role;

-- ---- 9. postcondition (house pattern: accumulate, raise once; reads the catalog, not the repo) -------------------------------------
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_missing text;
  f text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.storage_retirements'::regclass AND relrowsecurity) THEN
    problems := array_append(problems, 'RLS is not enabled on storage_retirements');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'storage_retirements') THEN
    problems := array_append(problems, 'storage_retirements has a policy (it must admit nobody)');
  END IF;
  IF has_table_privilege('anon', 'public.storage_retirements', 'SELECT, INSERT, UPDATE, DELETE')
  OR has_table_privilege('authenticated', 'public.storage_retirements', 'SELECT, INSERT, UPDATE, DELETE') THEN
    problems := array_append(problems, 'a session role holds a privilege on storage_retirements');
  END IF;
  IF NOT (has_table_privilege('service_role', 'public.storage_retirements', 'SELECT') AND has_table_privilege('service_role', 'public.storage_retirements', 'INSERT')
      AND has_table_privilege('service_role', 'public.storage_retirements', 'UPDATE') AND has_table_privilege('service_role', 'public.storage_retirements', 'DELETE')) THEN
    problems := array_append(problems, 'service_role lacks DML on storage_retirements');
  END IF;
  SELECT string_agg(DISTINCT a.tbl, ', ') INTO v_missing
    FROM public.storage_reference_arms() a
   WHERE NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgname = 'a_storage_ref_not_retired' AND t.tgrelid = ('public.' || quote_ident(a.tbl))::regclass AND t.tgenabled = 'O');
  IF v_missing IS NOT NULL THEN
    problems := array_append(problems, 'registry tables without an enabled a_storage_ref_not_retired trigger: ' || v_missing);
  END IF;
  FOREACH f IN ARRAY ARRAY[
    'public.enforce_storage_ref_not_retired()', 'public.enforce_soundoff_retention_marker()', 'public.storage_reference_arms()',
    'public.storage_ref_candidates(text,text)', 'public.storage_ref_lock_ns()', 'public.storage_ref_lock_slot(text,text)',
    'public.storage_refs_among(text,text[])', 'public.storage_retire_claim(text,text[],text,uuid)', 'public.storage_retire_finish(text,text[],boolean[])',
    'public.storage_retire_stale_claims(text,text,interval,integer)', 'public.storage_retire_prune(integer)'
  ] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE') THEN
      problems := array_append(problems, f || ' is executable by a session role');
    END IF;
  END LOOP;
  IF (SELECT provolatile FROM pg_proc WHERE oid = 'public.enforce_storage_ref_not_retired()'::regprocedure) <> 'v'
  OR (SELECT provolatile FROM pg_proc WHERE oid = 'public.storage_retire_claim(text,text[],text,uuid)'::regprocedure) <> 'v' THEN
    problems := array_append(problems, 'the barrier trigger and the claim must be VOLATILE (fresh snapshot after the locks)');
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'storage_retirements postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$post$;
