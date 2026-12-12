-- One live public share token per resource, issued atomically.
-- Plan: docs/superpowers/plans/2026-10-05-ci-review-fixes.md (PR B, Task 2)
--
-- Before: generate* actions revoked live tokens and inserted the new one in two
-- separate PostgREST requests. Two concurrent "Create link" clicks could both
-- revoke and then both insert (two live links, UI shows one); an insert failure
-- after the revoke left NO link. The email-time ensure path could likewise
-- insert a second live token next to a concurrent send's.
--
-- After: a partial unique index makes "one unrevoked token per resource" a
-- database fact, and issue_share_token() does revoke+insert (or reuse) in one
-- transaction under a per-resource advisory lock, so concurrent callers queue
-- instead of failing on the index.
--
-- Replay: the dedupe UPDATEs are no-ops when there are no duplicates (prod had
-- 0 rows in all three tables on 2026-10-05).

-- 1. Dedupe any existing duplicate live tokens (keep the newest per resource).
UPDATE public.ci_share_tokens t SET revoked_at = now()
WHERE t.revoked_at IS NULL AND EXISTS (
  SELECT 1 FROM public.ci_share_tokens n
  WHERE n.critical_incident_id = t.critical_incident_id AND n.revoked_at IS NULL
    AND (n.created_at, n.token) > (t.created_at, t.token));

UPDATE public.uir_share_tokens t SET revoked_at = now()
WHERE t.revoked_at IS NULL AND EXISTS (
  SELECT 1 FROM public.uir_share_tokens n
  WHERE n.uir_id = t.uir_id AND n.revoked_at IS NULL
    AND (n.created_at, n.token) > (t.created_at, t.token));

UPDATE public.inspection_share_tokens t SET revoked_at = now()
WHERE t.revoked_at IS NULL AND EXISTS (
  SELECT 1 FROM public.inspection_share_tokens n
  WHERE n.resource_kind = t.resource_kind AND n.resource_id = t.resource_id AND n.revoked_at IS NULL
    AND (n.created_at, n.token) > (t.created_at, t.token));

-- 2. The invariant.
CREATE UNIQUE INDEX IF NOT EXISTS ci_share_tokens_one_unrevoked
  ON public.ci_share_tokens (critical_incident_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uir_share_tokens_one_unrevoked
  ON public.uir_share_tokens (uir_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS inspection_share_tokens_one_unrevoked
  ON public.inspection_share_tokens (resource_kind, resource_id) WHERE revoked_at IS NULL;

-- 3. Atomic issue, under a per-resource advisory lock so concurrent callers
-- queue instead of failing on the index.
--   p_replace_token IS NULL  → create / email-time ensure: keep a usable live
--     token (a link already sent to a client keeps working; a second concurrent
--     "Create" is shown the first one), else revoke any stale one and mint.
--   p_replace_token = <shown> → regenerate: rotate only if the usable live token
--     is still the one the caller was looking at. If someone else rotated
--     first, return THEIR token (minted=false) rather than revoking a link
--     that was just handed out.
CREATE OR REPLACE FUNCTION public.issue_share_token(
  p_scope text, p_resource_kind text, p_resource_id uuid, p_token text,
  p_expires_at timestamptz, p_created_by uuid, p_replace_token text)
RETURNS TABLE (out_token text, out_expires_at timestamptz, out_last_seen_at timestamptz, out_minted boolean)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_token text;
  v_expires timestamptz;
  v_seen timestamptz;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('ci', 'uir', 'inspection') THEN
    RAISE EXCEPTION 'unknown share scope: %', p_scope USING ERRCODE = '22023';
  END IF;
  IF p_scope = 'inspection' AND p_resource_kind IS NULL THEN
    RAISE EXCEPTION 'resource_kind is required for inspection share tokens' USING ERRCODE = '22023';
  END IF;

  IF p_resource_id IS NULL THEN
    RAISE EXCEPTION 'resource_id is required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'share_token:' || p_scope || ':' || coalesce(p_resource_kind, '') || ':' || p_resource_id::text, 0));

  -- The current unrevoked token, if any (the unique index allows at most one).
  IF p_scope = 'ci' THEN
    SELECT t.token, t.expires_at, t.last_seen_at INTO v_token, v_expires, v_seen
    FROM public.ci_share_tokens t
    WHERE t.critical_incident_id = p_resource_id AND t.revoked_at IS NULL;
  ELSIF p_scope = 'uir' THEN
    SELECT t.token, t.expires_at, t.last_seen_at INTO v_token, v_expires, v_seen
    FROM public.uir_share_tokens t
    WHERE t.uir_id = p_resource_id AND t.revoked_at IS NULL;
  ELSE
    SELECT t.token, t.expires_at, t.last_seen_at INTO v_token, v_expires, v_seen
    FROM public.inspection_share_tokens t
    WHERE t.resource_kind = p_resource_kind AND t.resource_id = p_resource_id AND t.revoked_at IS NULL;
  END IF;

  IF v_token IS NOT NULL AND v_expires > now()
     AND (p_replace_token IS NULL OR p_replace_token <> v_token) THEN
    RETURN QUERY SELECT v_token, v_expires, v_seen, false;
    RETURN;
  END IF;

  -- Rotate: revoke whatever is unrevoked (the replaced token, or a stale
  -- expired one), then insert the new token.
  IF p_scope = 'ci' THEN
    UPDATE public.ci_share_tokens SET revoked_at = now()
    WHERE critical_incident_id = p_resource_id AND revoked_at IS NULL;
    INSERT INTO public.ci_share_tokens (token, critical_incident_id, expires_at, created_by)
    VALUES (p_token, p_resource_id, p_expires_at, p_created_by);
  ELSIF p_scope = 'uir' THEN
    UPDATE public.uir_share_tokens SET revoked_at = now()
    WHERE uir_id = p_resource_id AND revoked_at IS NULL;
    INSERT INTO public.uir_share_tokens (token, uir_id, expires_at, created_by)
    VALUES (p_token, p_resource_id, p_expires_at, p_created_by);
  ELSE
    UPDATE public.inspection_share_tokens SET revoked_at = now()
    WHERE resource_kind = p_resource_kind AND resource_id = p_resource_id AND revoked_at IS NULL;
    INSERT INTO public.inspection_share_tokens (token, resource_kind, resource_id, expires_at, created_by)
    VALUES (p_token, p_resource_kind, p_resource_id, p_expires_at, p_created_by);
  END IF;

  RETURN QUERY SELECT p_token, p_expires_at, NULL::timestamptz, true;
END;
$$;

REVOKE ALL ON FUNCTION public.issue_share_token(text, text, uuid, text, timestamptz, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_share_token(text, text, uuid, text, timestamptz, uuid, text) TO service_role;

COMMENT ON FUNCTION public.issue_share_token(text, text, uuid, text, timestamptz, uuid, text) IS
  'Atomically issue the single live public share token for a CI, UIR or inspection: create/ensure reuses a usable live token, regenerate (p_replace_token) is compare-and-swap. Service role only; callers gate the user first.';
