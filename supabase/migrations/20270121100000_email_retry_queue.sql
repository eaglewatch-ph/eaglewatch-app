-- Per-recipient email retry queue (#2288).
--
-- The notifier fan-outs (notifyAdmins, notifySupervisors) treat "at least one recipient accepted" as the email leg done (the emailed-occurrence
-- marker and the digest cadence key off it, and an accepted recipient must never be re-mailed). A recipient whose own send FAILED was therefore
-- never emailed again. lib/notifications/email-retry.ts now parks each failed send here, and the email-retry cron (every 15 min) re-sends it
-- with the same Idempotency-Key until it is delivered, suppressed, out of attempts, or older than 24 h (expires_at).
--
-- Access: RLS on, NO policy, and no session role holds any privilege: the rows carry recipient addresses and the full email bodies. Only the
-- service role (the notifier code and the cron) reads and writes them.
--
-- DEPLOY: no code depends on this table being present before the merge (the enqueue helper logs and carries on, the cron throws until it
-- exists), so the order is free. BACKOUT (hand-run, not a migration): DROP TABLE public.email_retry_queue;

CREATE TABLE public.email_retry_queue (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at       timestamptz NOT NULL DEFAULT now(),
  to_email         text        NOT NULL,
  subject          text        NOT NULL,
  html             text        NOT NULL,
  from_email       text        NULL,     -- the sender override of the failed send (NULL = the default RESEND_FROM_EMAIL)
  reply_to         jsonb       NULL,     -- a string or an array of strings, exactly as SendEmailArgs.replyTo
  idempotency_key  text        NULL,     -- the failed send's Resend Idempotency-Key: a retry inside 24 h can never double-deliver
  source           text        NOT NULL, -- Email Activity Log labels, so the retry shows up under the same source / kind / resource
  kind             text        NOT NULL,
  resource_type    text        NULL,
  resource_id      text        NULL,
  audience_context jsonb       NULL,     -- what the notifier needs to re-resolve WHO the notice is for at retry time (the per-call audience override and the per-event ids); NULL = unknown, the cron drops the row
  attempts         int         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  last_error       text        NULL,
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);

COMMENT ON TABLE public.email_retry_queue IS
  'Failed per-recipient notifier emails waiting for a retry (cron email-retry, every 15 min). Holds recipient addresses and email bodies: service_role only, no policy, no session privilege.';

CREATE INDEX email_retry_queue_next_attempt_idx ON public.email_retry_queue (next_attempt_at);

ALTER TABLE public.email_retry_queue ENABLE ROW LEVEL SECURITY;

-- Grants (h27, h29, h32): closed first, then the minimum for the notifier code (INSERT) and the cron (SELECT, UPDATE, DELETE).
-- table-grant-ok: email_retry_queue — no session role holds any privilege and there is no policy (recipient addresses and email bodies are service-role only); service_role SELECT, INSERT, UPDATE and DELETE; its identity column needs no sequence grant.
REVOKE ALL ON public.email_retry_queue FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.email_retry_queue TO service_role;
