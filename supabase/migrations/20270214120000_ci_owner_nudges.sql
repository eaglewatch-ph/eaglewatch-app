-- 20270214120000_ci_owner_nudges.sql
-- Log of "Nudge owner" reminders an admin sent on an UNRESOLVED critical incident. It powers the per-incident 12 h cooldown and the
-- "Nudged 3h ago" chip. Same job as discipline_case_nudges (20260629120100), but nothing here is read from a signed-in session:
-- the nudge action and the page loaders read and write it with the service role after their own admin gate.
--
-- Access: RLS on, NO policy, and no session role holds any privilege (pattern: email_retry_queue, 20270121100000). Only the service role
-- reads and writes it; the log is append-only, so it gets no UPDATE or DELETE.
--
-- DEPLOY: the nudge button and the table ship in one PR; the registry row is in the next migration. BACKOUT (hand-run, not a migration):
-- DROP TABLE public.ci_owner_nudges;

CREATE TABLE public.ci_owner_nudges (
  id                    bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  critical_incident_id  uuid        NOT NULL REFERENCES public.sa_critical_incidents(id) ON DELETE CASCADE,
  nudged_by             uuid        NOT NULL,  -- the admin who clicked; no FK, like discipline_case_nudges
  recipient_id          uuid        NOT NULL,  -- who was reminded: the owner, else the filer
  nudged_at             timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.ci_owner_nudges IS
  'Append-only log of Nudge owner reminders on unresolved critical incidents (12 h cooldown + "Nudged Xh ago" chip). service_role only, no policy, no session privilege.';

-- Latest-nudge-per-incident lookups (cooldown + chip).
CREATE INDEX ci_owner_nudges_incident_idx
  ON public.ci_owner_nudges (critical_incident_id, nudged_at DESC);

ALTER TABLE public.ci_owner_nudges ENABLE ROW LEVEL SECURITY;

-- Grants (h27, h29, h32): closed first, then the minimum for the nudge action (INSERT) and its readers (SELECT).
-- table-grant-ok: ci_owner_nudges — no session role holds any privilege and there is no policy (written and read only by server actions after an admin gate); service_role SELECT and INSERT; its identity column needs no sequence grant.
REVOKE ALL ON public.ci_owner_nudges FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.ci_owner_nudges TO service_role;
