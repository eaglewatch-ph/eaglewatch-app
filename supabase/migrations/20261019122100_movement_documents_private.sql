-- supabase/migrations/20261019122100_movement_documents_private.sql
--
-- PR #1533, part A: PRIVATE MOVEMENT ATTACHMENTS (HR documents). docs/superpowers/plans/2026-10-19-storage-retirement-a-b-c.md (rev 3.1; rev 2's
-- A text stands except as noted in rev 3). Guard-movement attachments (birth / marriage certificates, medical and leave proofs, AWOL and RBTD
-- documents, IAS explanations, 3rd-day proofs) were stored in the PUBLIC `photos` bucket: anyone holding the URL could read an HR document.
-- They now live in the PRIVATE bucket `movement-documents` and are shown through a signed-URL route (app/api/movements/attachment/route.ts).
--
-- Stored reference   `movement-documents/<key>` (self-describing, never a URL). Legacy rows keep their public photos URL until the owner-run
--                    move script (scripts/storage-cleanup/move-movement-attachments.mjs) rewrites them. A reference of this shape can never
--                    equal a photos object name, so the photos orphan functions cannot be confused by it, and R's storage_ref_candidates
--                    already understands it (RAW matching only: a literal %41 in a key is a literal %41).
-- KEY LAYOUTS       (decided here; the upload INSERT policy enforces them, so ownership can be read off the path)
--                      guard-movements/<slot>/<uid>/<ts>-<id>.<ext>   movement forms, MovementPanel (slot = the form's field), 3rd-day proofs,
--                                                                     and the server-side upload fallbacks (payload.ts, submit.ts)
--                      ias/<uid>/<ts>-<id>.<ext>                       the IAS "guard's explanation" upload (discipline-cases); the IAS record
--                                                                     id is not known before the file is uploaded, so the path carries the
--                                                                     uploader, not the case
--                    Objects MOVED from `photos` keep their old names byte-for-byte (the destination name is the source name), so they may sit
--                    under any prefix, including discipline/ias_guard_explanation/<uid>/...; they are service-role copies with a NULL owner.
-- WHO MAY UPLOAD    an ACTIVE user who is admin tier or supervisor (is_admin_or_supervisor() = is_admin_tier() OR role supervisor; the discipline
--                   editor of an IAS case holds an admin-tier role) and only into their OWN uid segment ([3] of guard-movements/..., [2] of
--                   ias/...) with exactly that many folders. Storage stamps owner_id = auth.uid() on every session upload (prod: every app
--                   upload since 2026-06-15). NO SELECT and NO DELETE policy for any session role: the bucket is private and a signed URL is minted
--                   server-side with the service role after the route has proved the caller can see the owning row. An orphan upload is removed only
--                   by the cleanup cron through R's claim/remove/finish.
--
-- ONE PARSE, ONE RULE SET   movement_ref_parse() is the single grammar (mirrored by lib/movements/attachment-ref.ts; both are run through the
--                     table-driven fixture lib/movements/attachment-ref.fixture.json), movement_document_ref_owned_by() the single ownership rule.
--                     The trigger calls the helper; every ADMIN-CLIENT writer of these columns (setIasGuardExplanation and the other
--                     service-role writers) calls the same helper with the authenticated caller's uid before writing. Grammar:
--                       - the whole reference is limited to URL-safe characters [A-Za-z0-9._~%!$&'()*+,;=:@/-]: no whitespace (leading or trailing
--                         included - nothing is trimmed), control or non-ASCII characters, no query ('?'), fragment ('#') or backslash;
--                       - no empty, '.' or '..' path segment; a legacy URL path additionally carries no %2e / %2f / %5c / %00 (encoded dot,
--                         slash, backslash, NUL), so the raw and the decoded reading can never name different directories;
--                       - private: exactly the lower-case prefix `movement-documents/` and a non-empty key, matched RAW (`movement-documents/
--                         movement-documents/x` is the key `movement-documents/x`, which no namespace admits);
--                       - legacy: http(s)://host/storage/v1/object/[public/]photos/<path>. The host is NOT trusted: nothing ever fetches or redirects
--                         to the stored host (the route and the move script rebuild the URL from bucket + path on the project's own origin).
--                     NAMESPACE PER COLUMN: guard_movement_reports / leave_3rd_day_status keys must start guard-movements/, ias_records keys ias/
--                     (legacy URL paths: guard-movements/ and discipline/ias_guard_explanation/). MOVED IAS objects keep their source name
--                     byte-for-byte, so the route and the CAS also admit `discipline/ias_guard_explanation/` for the IAS column (plan deviation:
--                     rev 3 says only ias/; the move script cannot rename).
-- Forged references   enforce_movement_attachment_ref() BEFORE INSERT OR UPDATE OF <registry columns> on guard_movement_reports,
--                     leave_3rd_day_status and ias_records. It acts for the JWT role `authenticated` only (admins included). Why not more:
--                       - service_role / absent claim (cron, migrations, psql, the owner's move script via movement_attachment_cas) pass ON PURPOSE;
--                       - IAS: setIasGuardExplanation writes ias_records through the ADMIN client after its own requireDisciplineEditor() gate, so
--                         this trigger sees service_role and does nothing for it. Each such writer therefore calls
--                         movement_document_ref_owned_by(value, caller uid, scope) itself unless the value is unchanged (a service-role caller is
--                         trusted to do so; the helper is service_role only). R's retirement trigger DOES fire for it. The trigger is attached to
--                         ias_records anyway so a direct SESSION write of guard_explanation_url cannot plant a foreign key either.
--                     For an authenticated write only NEW references are judged (scalar: changed; array: elements not in OLD), so an edit that
--                     keeps its old attachments does no work. A new reference must be
--                       (a) `movement-documents/<k>` in the column's namespace whose object exists in that bucket with
--                           COALESCE(owner_id, owner::text) = auth.uid() (moved objects have no owner, so no user can re-reference somebody
--                           else's moved document), or
--                       (b) a legacy public photos URL in the column's namespace WHILE app_settings['movement.legacy_public_refs'] = 'true' (stale
--                           tabs and the offline queue; the owner flips it to 'false' after move pass 1 and a missing row counts as 'false') and
--                           EVERY candidate object (raw path AND percent-decoded path) that exists is owned by the caller, at least one existing -
--                           an own object literally named a%41 can never vouch for somebody else's aA,
--                     anything else raises 42501. Only the empty string is skipped (it references nothing).
-- Parent binding      guard_leave_3rd_day_parent() BEFORE UPDATE OF parent_movement_id on leave_3rd_day_status: every role except service_role / an
--                     absent claim gets 42501 when the parent changes (admins included). No app path updates a child's parent (children are only
--                     inserted and deleted), and RLS alone let a supervisor/SA re-parent any child, which would have shown a child's attachment
--                     through a visible parent (R2-1). The route additionally requires child AND parent to be visible to the session.
-- Orphans             get_orphan_movement_document_paths(limit_n) (service_role only): objects of the bucket, older than 8 days, referenced by none of
--                     the three tables - private references raw-only, legacy public URLs raw AND decoded (a copied-but-not-yet-rewritten destination
--                     is protected while its row is still legacy). The claim (R) re-checks under its locks but sees only private references: a claimed
--                     copy makes the move script's later CAS fail with EW410 (R's trigger), so the row simply stays legacy and is replanned.
-- Move script CAS     movement_attachment_cas(table, id, column, old, new) (service_role only): compare-and-set one reference to a movement-documents
--                     reference, with an IN-FUNCTION allowlist of the 22 columns (scalar and array). R's retirement trigger fires on it.
--
-- Replay-safe: ON CONFLICT upserts, DROP ... IF EXISTS before CREATE, CREATE OR REPLACE. A from-zero replay has empty tables and no objects.

-- ---- 1. the private bucket -------------------------------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('movement-documents', 'movement-documents', false, 10485760,
        ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/bmp', 'image/avif', 'application/pdf'])
ON CONFLICT (id) DO UPDATE
   SET public = false,
       file_size_limit = EXCLUDED.file_size_limit,
       allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ---- 2. upload policy (no SELECT / UPDATE / DELETE policy for any session role) ----------------------------------------------------
DROP POLICY IF EXISTS movement_documents_insert ON storage.objects;
CREATE POLICY movement_documents_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user())
    AND bucket_id = 'movement-documents'
    AND (SELECT public.is_admin_or_supervisor())
    AND (
      (  (storage.foldername(name))[1] = 'guard-movements'
         AND array_length(storage.foldername(name), 1) = 3
         AND (storage.foldername(name))[3] = (SELECT auth.uid())::text )
      OR
      (  (storage.foldername(name))[1] = 'ias'
         AND array_length(storage.foldername(name), 1) = 2
         AND (storage.foldername(name))[2] = (SELECT auth.uid())::text )
    )
  );

-- ---- 3. the legacy switch ----------------------------------------------------------------------------------------------------------
INSERT INTO public.app_settings (key, value) VALUES ('movement.legacy_public_refs', 'true')
ON CONFLICT (key) DO NOTHING;

-- ---- 3b. the single parse and the single ownership rule ---------------------------------------------------------------------------------
-- kind: empty | private | legacy | invalid. path: the RAW key (private) or the RAW path after /photos/ (legacy). bucket: movement-documents | photos.
CREATE OR REPLACE FUNCTION public.movement_ref_parse(p_ref text)
 RETURNS TABLE(kind text, bucket text, path text)
 LANGUAGE plpgsql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_m text[];
  v_path text;
BEGIN
  IF p_ref IS NULL OR p_ref = '' THEN
    kind := 'empty';
    RETURN NEXT;
    RETURN;
  END IF;
  kind := 'invalid';
  IF p_ref !~ '^[A-Za-z0-9._~%!$&''()*+,;=:@/-]+$' THEN
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_ref ~ '^movement-documents/.' THEN
    v_path := substr(p_ref, length('movement-documents/') + 1);
    IF v_path !~ '(^|/)(\.{0,2})?(/|$)' AND v_path !~ '//' THEN
      kind := 'private';
      bucket := 'movement-documents';
      path := v_path;
    END IF;
    RETURN NEXT;
    RETURN;
  END IF;
  v_m := regexp_match(p_ref, '^https?://[A-Za-z0-9.-]+(?::[0-9]+)?/storage/v1/object/(?:public/)?photos/(.+)$');
  IF v_m IS NOT NULL THEN
    v_path := v_m[1];
    IF v_path !~ '(^|/)(\.{0,2})?(/|$)' AND v_path !~ '//' AND v_path !~* '%(2e|2f|5c|00)' THEN
      kind := 'legacy';
      bucket := 'photos';
      path := v_path;
    END IF;
  END IF;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.movement_ref_parse(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.movement_ref_parse(text) TO service_role;

-- p_scope: 'movement' (guard_movement_reports, leave_3rd_day_status) | 'ias' (ias_records). The legacy switch and every ownership rule live here.
CREATE OR REPLACE FUNCTION public.movement_document_ref_owned_by(p_ref text, p_uid uuid, p_scope text DEFAULT 'movement')
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_p     record;
  v_pfx   text;
  v_lpfx  text;
  v_ok    boolean;
BEGIN
  SELECT * INTO v_p FROM public.movement_ref_parse(p_ref);
  IF v_p.kind = 'empty' THEN
    RETURN true;
  END IF;
  IF p_uid IS NULL OR p_scope IS NULL OR p_scope NOT IN ('movement', 'ias') OR v_p.kind NOT IN ('private', 'legacy') THEN
    RETURN false;
  END IF;
  v_pfx := CASE p_scope WHEN 'ias' THEN 'ias/' ELSE 'guard-movements/' END;
  v_lpfx := CASE p_scope WHEN 'ias' THEN 'discipline/ias_guard_explanation/' ELSE 'guard-movements/' END;
  IF v_p.kind = 'private' THEN
    RETURN left(v_p.path, length(v_pfx)) = v_pfx
       AND EXISTS (
         SELECT 1 FROM storage.objects o
          WHERE o.bucket_id = 'movement-documents'
            AND o.name = v_p.path
            AND COALESCE(o.owner_id, o.owner::text) = p_uid::text);
  END IF;
  -- legacy
  IF coalesce((SELECT s.value FROM public.app_settings s WHERE s.key = 'movement.legacy_public_refs'), 'false') <> 'true' THEN
    RETURN false;
  END IF;
  IF left(v_p.path, length(v_lpfx)) <> v_lpfx THEN
    RETURN false;
  END IF;
  SELECT count(o.name) > 0
         AND bool_and(left(c.name, length(v_lpfx)) = v_lpfx AND (o.name IS NULL OR COALESCE(COALESCE(o.owner_id, o.owner::text) = p_uid::text, false)))
    INTO v_ok
    FROM public.storage_ref_candidates(p_ref, 'photos') c
    LEFT JOIN storage.objects o ON o.bucket_id = 'photos' AND o.name = c.name
   WHERE c.bucket_id = 'photos';
  RETURN coalesce(v_ok, false);
END;
$function$;

REVOKE ALL ON FUNCTION public.movement_document_ref_owned_by(text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.movement_document_ref_owned_by(text, uuid, text) TO service_role;

-- ---- 4. forged-reference trigger ---------------------------------------------------------------------------------------------------
-- TG_ARGV = (column, kind) pairs from the registry. SECURITY DEFINER: it reads storage.objects, which a session cannot.
CREATE OR REPLACE FUNCTION public.enforce_movement_attachment_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  -- Keys on the JWT role claim (pattern: enforce_sa_soundoff_provenance): an ABSENT claim and service_role pass on purpose.
  v_role   text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_uid    text := (SELECT auth.uid())::text;
  v_new    jsonb := to_jsonb(NEW);
  v_old    jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  v_refs   text[] := ARRAY[]::text[];
  v_part   text[];
  v_scope  text;
  v_ref    text;
  v_col    text;
  v_kind   text;
  v_n      jsonb;
  v_o      jsonb;
  i        integer;
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  FOR i IN 0 .. (TG_NARGS / 2) - 1 LOOP
    v_col := TG_ARGV[i * 2];
    v_kind := TG_ARGV[i * 2 + 1];
    v_n := v_new -> v_col;
    CONTINUE WHEN v_n IS NULL OR jsonb_typeof(v_n) = 'null';
    v_o := v_old -> v_col;
    IF v_kind = 'scalar' THEN
      IF jsonb_typeof(v_n) = 'string' AND v_n IS DISTINCT FROM v_o THEN
        v_refs := array_append(v_refs, v_new ->> v_col);
      END IF;
    ELSIF jsonb_typeof(v_n) = 'array' THEN
      SELECT coalesce(array_agg(e), ARRAY[]::text[]) INTO v_part
        FROM jsonb_array_elements_text(v_n) AS e
       WHERE e IS NOT NULL AND NOT coalesce(jsonb_typeof(v_o) = 'array' AND v_o ? e, false);
      v_refs := v_refs || v_part;
    END IF;
  END LOOP;
  IF cardinality(v_refs) = 0 THEN
    RETURN NEW;
  END IF;

  v_scope := CASE WHEN TG_TABLE_NAME = 'ias_records' THEN 'ias' ELSE 'movement' END;
  FOREACH v_ref IN ARRAY v_refs LOOP
    CONTINUE WHEN v_ref = '';
    IF NOT public.movement_document_ref_owned_by(v_ref, v_uid::uuid, v_scope) THEN
      RAISE EXCEPTION 'This attachment is not one you uploaded.' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.enforce_movement_attachment_ref() FROM PUBLIC, anon, authenticated;

-- attached from the registry, so the columns can never drift from R's list (scripts/lib/orphan-photo-ref-invariant.mjs keeps the registry honest)
DO $trg$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT a.tbl,
           string_agg(quote_ident(a.col), ', ' ORDER BY a.col) AS cols,
           string_agg(quote_literal(a.col) || ', ' || quote_literal(a.kind), ', ' ORDER BY a.col) AS args
      FROM public.storage_reference_arms() a
     WHERE a.tbl IN ('guard_movement_reports', 'leave_3rd_day_status', 'ias_records')
     GROUP BY a.tbl
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_movement_attachment_ref ON public.%I', r.tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_movement_attachment_ref BEFORE INSERT OR UPDATE OF %s ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_movement_attachment_ref(%s)',
      r.cols, r.tbl, r.args);
  END LOOP;
END
$trg$;

-- ---- 5. parent binding of the 3rd-day child -------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_leave_3rd_day_parent()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  -- service_role (repairs) and an absent claim (migrations, psql) pass; every other role, admins included, may not re-parent a child.
  IF v_role IN ('', 'service_role') THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_movement_id IS DISTINCT FROM OLD.parent_movement_id THEN
    RAISE EXCEPTION 'A 3rd-day update cannot be moved to another movement.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_leave_3rd_day_parent() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_leave_3rd_day_parent_guard ON public.leave_3rd_day_status;
CREATE TRIGGER trg_leave_3rd_day_parent_guard
  BEFORE UPDATE OF parent_movement_id ON public.leave_3rd_day_status
  FOR EACH ROW EXECUTE FUNCTION public.guard_leave_3rd_day_parent();

-- ---- 6. orphan listing for the cleanup cron ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_orphan_movement_document_paths(limit_n integer DEFAULT 5000)
 RETURNS TABLE(name text, size_bytes bigint, created_at timestamp with time zone, folder text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_refs text;
BEGIN
  SELECT string_agg(
           CASE a.kind
             WHEN 'array' THEN format('SELECT u AS ref FROM (SELECT unnest(%1$I) AS u FROM public.%2$I) t WHERE u IS NOT NULL', a.col, a.tbl)
             ELSE format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', a.col, a.tbl)
           END, ' UNION ALL ')
    INTO v_refs
    FROM public.storage_reference_arms() a
   WHERE a.tbl IN ('guard_movement_reports', 'leave_3rd_day_status', 'ias_records');
  -- storage_ref_candidates: `movement-documents/<k>` -> (movement-documents, k) RAW only; a legacy public URL -> its path raw AND decoded (bucket
  -- photos, which is why any candidate NAME protects the object of that name: a moved object keeps its source name byte-for-byte).
  RETURN QUERY EXECUTE format($q$
    WITH refs AS (%s),
    cand AS (SELECT DISTINCT c.name AS n FROM refs r CROSS JOIN LATERAL public.storage_ref_candidates(r.ref, 'photos') c)
    SELECT o.name, (o.metadata->>'size')::bigint, o.created_at, split_part(o.name, '/', 1)
      FROM storage.objects o
      LEFT JOIN cand ON cand.n = o.name
     WHERE o.bucket_id = 'movement-documents'
       AND o.metadata->>'size' IS NOT NULL
       AND cand.n IS NULL
       AND o.created_at < now() - interval '8 days'
     ORDER BY (o.metadata->>'size')::bigint DESC, o.name
     LIMIT GREATEST(1, COALESCE($1, 5000))
  $q$, v_refs) USING limit_n;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_orphan_movement_document_paths(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_orphan_movement_document_paths(integer) TO service_role;

-- ---- 7. compare-and-set for the move script -------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.movement_attachment_cas(p_table text, p_id uuid, p_col text, p_old text, p_new text)
 RETURNS boolean
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_kind text;
  v_n    integer;
BEGIN
  -- the allowlist lives HERE (not in the caller): table, column, scalar|array
  SELECT w.kind INTO v_kind
    FROM (VALUES
      ('guard_movement_reports', 'ml_birth_cert_url', 'scalar'),
      ('guard_movement_reports', 'pl_marriage_cert_url', 'scalar'),
      ('guard_movement_reports', 'ui_explanation_url', 'scalar'),
      ('guard_movement_reports', 'ui_ias_url', 'scalar'),
      ('guard_movement_reports', 'ui_others_url', 'scalar'),
      ('guard_movement_reports', 'vl_proof_ticket_url', 'scalar'),
      ('guard_movement_reports', 'awol_attachment_url', 'scalar'),
      ('guard_movement_reports', 'el_attachment_url', 'scalar'),
      ('guard_movement_reports', 'sl_attachment_url', 'scalar'),
      ('guard_movement_reports', 'tl_attachment_url', 'scalar'),
      ('guard_movement_reports', 'rbtd_attachment_url', 'scalar'),
      ('guard_movement_reports', 'scr_texted_attachment_url', 'scalar'),
      ('guard_movement_reports', 'scr_called_attachment_url', 'scalar'),
      ('guard_movement_reports', 'scr_proof_attachment_url', 'scalar'),
      ('guard_movement_reports', 'rbtd_texted_attachment_url', 'scalar'),
      ('guard_movement_reports', 'rbtd_called_attachment_url', 'scalar'),
      ('guard_movement_reports', 'rbtd_proof_attachment_url', 'scalar'),
      ('guard_movement_reports', 'rbtd_guard_explanation_url', 'scalar'),
      ('guard_movement_reports', 'rbtd_atd_attachment_url', 'scalar'),
      ('guard_movement_reports', 'photo_urls', 'array'),
      ('leave_3rd_day_status', 'attachment_url', 'scalar'),
      ('ias_records', 'guard_explanation_url', 'scalar')
    ) AS w(tbl, col, kind)
   WHERE w.tbl = p_table AND w.col = p_col;
  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'movement_attachment_cas: % . % is not an attachment column', p_table, p_col USING ERRCODE = '22023';
  END IF;
  IF p_old IS NULL OR p_new IS NULL OR (SELECT pr.kind FROM public.movement_ref_parse(p_new) pr) <> 'private' THEN
    RAISE EXCEPTION 'movement_attachment_cas: the new value must be a movement-documents reference and the old one must be set' USING ERRCODE = '22023';
  END IF;
  -- namespace per column: a moved IAS object keeps its source name (discipline/ias_guard_explanation/...), a new IAS upload is ias/<uid>/...
  IF NOT (CASE WHEN p_table = 'ias_records'
               THEN p_new LIKE 'movement-documents/ias/%' OR left(p_new, length('movement-documents/discipline/ias_guard_explanation/')) = 'movement-documents/discipline/ias_guard_explanation/'
               ELSE p_new LIKE 'movement-documents/guard-movements/%' END) THEN
    RAISE EXCEPTION 'movement_attachment_cas: the new key is outside the column namespace' USING ERRCODE = '22023';
  END IF;
  IF v_kind = 'scalar' THEN
    EXECUTE format('UPDATE public.%I SET %I = $1 WHERE id = $2 AND %I = $3', p_table, p_col, p_col) USING p_new, p_id, p_old;
  ELSE
    EXECUTE format('UPDATE public.%I SET %I = array_replace(%I, $3, $1) WHERE id = $2 AND $3 = ANY (%I)', p_table, p_col, p_col, p_col) USING p_new, p_id, p_old;
  END IF;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n = 1;   -- false = somebody changed the row since the plan: it stays legacy and is replanned next run
END;
$function$;

REVOKE ALL ON FUNCTION public.movement_attachment_cas(text, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.movement_attachment_cas(text, uuid, text, text, text) TO service_role;

-- ---- 8. postcondition ------------------------------------------------------------------------------------------------------------------
DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'movement-documents' AND public = false AND file_size_limit = 10485760) THEN
    RAISE EXCEPTION 'movement-documents must exist, private, 10 MB';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname = 'trg_movement_attachment_ref' AND NOT t.tgisinternal
          AND c.relname IN ('guard_movement_reports', 'leave_3rd_day_status', 'ias_records')) <> 3 THEN
    RAISE EXCEPTION 'trg_movement_attachment_ref must be on the three tables';
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname IN ('movement_ref_parse', 'movement_document_ref_owned_by')) <> 2 THEN
    RAISE EXCEPTION 'the parse and the ownership helper must exist';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
               AND (qual ILIKE '%movement-documents%' OR with_check ILIKE '%movement-documents%') AND cmd <> 'INSERT') THEN
    RAISE EXCEPTION 'movement-documents must have no SELECT / UPDATE / DELETE policy';
  END IF;
END
$post$;
