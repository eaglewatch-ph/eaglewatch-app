-- Once-only personal guard-request notices (#2375).
--
-- fanOutNotifications writes an inbox row and sends one email per recipient with no once-only key, so an event processed twice (the nightly
-- materialize cron re-runs a licence-hold notice every night until it is marked delivered) reached every recipient again. A caller that has a stable
-- event instance now passes an event key; each (event key, kind, recipient) is claimed here with INSERT ... ON CONFLICT DO NOTHING, and only newly
-- claimed rows are written and emailed. A claim is deleted when its inbox insert did not go through, so the retry can send.
--
-- Access: RLS on, NO policy, no session role holds any privilege. Only the service role (the fan-out code) reads, inserts and deletes.
--
-- DEPLOY: the order is free. Until this table exists the fan-out logs a constant message and sends as before (no once-only guard).
-- BACKOUT (hand-run, not a migration): DROP TABLE public.guard_request_notice_claims;

CREATE TABLE public.guard_request_notice_claims (
  claim_key   text        PRIMARY KEY,  -- `<event key>|<kind>|<recipient id>`
  request_id  uuid        NOT NULL REFERENCES public.guard_requests (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.guard_request_notice_claims IS
  'Once-only claims for personal guard-request notices (fanOutNotifications eventKey): one row per (event, kind, recipient) already written. service_role only, no policy, no session privilege.';

CREATE INDEX guard_request_notice_claims_request_idx ON public.guard_request_notice_claims (request_id);

ALTER TABLE public.guard_request_notice_claims ENABLE ROW LEVEL SECURITY;

-- Grants (h27, h29, h32): closed first, then the minimum for the fan-out code (SELECT for the insert's RETURNING, INSERT, DELETE for the release).
-- table-grant-ok: guard_request_notice_claims — no session role holds any privilege and there is no policy (internal once-only bookkeeping); service_role SELECT, INSERT and DELETE only.
REVOKE ALL ON public.guard_request_notice_claims FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.guard_request_notice_claims TO service_role;
