-- Once-only personal guard-request notices (#2375).
--
-- fanOutNotifications writes an inbox row and sends one email per recipient with no once-only key, so an event processed twice (the nightly
-- materialize cron re-runs a licence-hold notice every night until it is marked delivered) reached every recipient again. A caller that has a stable
-- event instance now passes an event key; each (event key, kind, recipient) is claimed here with INSERT ... ON CONFLICT DO NOTHING, and only newly
-- claimed rows are written and emailed. The claim and the inbox insert are ONE statement (public.guard_request_claim_notices), so a claim can never
-- outlive a missing inbox row: either both commit or neither does, and nothing has to be released afterwards.
--
-- Access: RLS on, NO policy, no session role holds any privilege. Only the service role reads and inserts (directly, and through the function).
--
-- DEPLOY: the order is free. Until the function / table exist the fan-out logs a constant message and sends as before (no once-only guard).
-- BACKOUT (hand-run, not a migration): DROP FUNCTION public.guard_request_claim_notices(uuid, jsonb); DROP TABLE public.guard_request_notice_claims;

CREATE TABLE public.guard_request_notice_claims (
  claim_key   text        PRIMARY KEY,  -- `<event key>|<kind>|<recipient id>`
  request_id  uuid        NOT NULL REFERENCES public.guard_requests (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.guard_request_notice_claims IS
  'Once-only claims for personal guard-request notices (fanOutNotifications eventKey): one row per (event, kind, recipient) already written. service_role only, no policy, no session privilege.';

CREATE INDEX guard_request_notice_claims_request_idx ON public.guard_request_notice_claims (request_id);

ALTER TABLE public.guard_request_notice_claims ENABLE ROW LEVEL SECURITY;

-- Grants (h27, h29, h32): closed first, then the minimum for the function below (SELECT for the insert's RETURNING, INSERT).
-- table-grant-ok: guard_request_notice_claims — no session role holds any privilege and there is no policy (internal once-only bookkeeping); service_role SELECT and INSERT only.
REVOKE ALL ON public.guard_request_notice_claims FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.guard_request_notice_claims TO service_role;

-- Claim + inbox insert in one statement (R1-B1). p_rows: [{ claim_key, recipient_id, kind, related_request_id, related_guard_id?, payload }, ...].
-- A notification row is written only for a claim this call newly took (a repeat of the same key writes nothing); the written rows are returned so the
-- caller can email them. The columns are listed explicitly so id / created_at / read_at take their defaults. SECURITY INVOKER: service_role holds
-- INSERT on both tables and bypasses RLS; nobody else can execute it.
CREATE FUNCTION public.guard_request_claim_notices(p_request_id uuid, p_rows jsonb)
RETURNS TABLE (id uuid, recipient_id uuid, kind text)
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $f$
  WITH wanted AS (
    SELECT DISTINCT ON (r.claim_key) r.claim_key, r.recipient_id, r.kind, r.related_request_id, r.related_guard_id, r.payload
    FROM jsonb_to_recordset(p_rows) AS r(claim_key text, recipient_id uuid, kind text, related_request_id uuid, related_guard_id uuid, payload jsonb)
    ORDER BY r.claim_key
  ),
  won AS (
    INSERT INTO public.guard_request_notice_claims (claim_key, request_id)
    SELECT DISTINCT w.claim_key, p_request_id FROM wanted w
    ON CONFLICT (claim_key) DO NOTHING
    RETURNING claim_key
  )
  INSERT INTO public.notifications (recipient_id, kind, related_request_id, related_guard_id, payload)
  SELECT w.recipient_id, w.kind, w.related_request_id, w.related_guard_id, COALESCE(w.payload, '{}'::jsonb)
  FROM wanted w
  JOIN won ON won.claim_key = w.claim_key
  RETURNING notifications.id, notifications.recipient_id, notifications.kind;
$f$;
REVOKE EXECUTE ON FUNCTION public.guard_request_claim_notices(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_request_claim_notices(uuid, jsonb) TO service_role;
