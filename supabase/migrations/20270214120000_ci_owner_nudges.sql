-- 20270214120000_ci_owner_nudges.sql
-- Log of "Nudge owner" reminders an admin sent on an UNRESOLVED critical incident. It powers the per-incident 12 h cooldown and the
-- "Nudged 3h ago" chip. Same job as discipline_case_nudges (20260629120100), but nothing here is read from a signed-in session:
-- the nudge action and the page loaders read and write it with the service role after their own admin gate.
--
-- Access: RLS on, NO policy, and no session role holds any privilege (pattern: email_retry_queue, 20270121100000). Only the service role
-- reads and writes it; the log is append-only, so it gets no UPDATE or DELETE.
--
-- ci_commit_owner_nudge() is the one step that commits a nudge: it locks the incident row, re-checks that the case is still unresolved,
-- still has the same owner, and is outside the cooldown, then writes the in-app notification and the log row in ONE transaction. Two
-- admins clicking together wait on the row lock, so the later click finds the earlier log entry; a commit that fails writes nothing, so
-- the server action sends the email only after a 'won' outcome.
--
-- DEPLOY: the nudge button, the table and the function ship in one PR; the registry row is in the next migration. BACKOUT (hand-run, not a
-- migration): DROP FUNCTION public.ci_commit_owner_nudge(uuid, uuid, uuid, int, text, jsonb); DROP TABLE public.ci_owner_nudges;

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

-- One nudge, committed atomically. Outcomes: 'gone' (no such live incident), 'resolved', 'changed' (the owner / filer is no longer
-- p_recipient_id), 'cooldown' (a nudge for this incident is younger than p_cooldown_hours), 'won' (both rows written; nudged_at is the log
-- row's database time). SECURITY INVOKER: service_role holds the table privileges it needs; no session role may execute it.
CREATE OR REPLACE FUNCTION public.ci_commit_owner_nudge(
  p_incident_id    uuid,
  p_nudged_by      uuid,
  p_recipient_id   uuid,
  p_cooldown_hours int,
  p_kind           text,
  p_payload        jsonb
)
RETURNS TABLE (outcome text, nudged_at timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_status   text;
  v_assigned uuid;
  v_filer    uuid;
  v_at       timestamptz;
BEGIN
  -- The per-incident lock: a concurrent nudge waits here, then sees this one's log row in the cooldown check below.
  SELECT i.status, i.assigned_to, i.submitted_by
    INTO v_status, v_assigned, v_filer
    FROM public.sa_critical_incidents i
   WHERE i.id = p_incident_id AND i.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'gone'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_status IS DISTINCT FROM 'unresolved' THEN
    RETURN QUERY SELECT 'resolved'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF coalesce(v_assigned, v_filer) IS DISTINCT FROM p_recipient_id THEN
    RETURN QUERY SELECT 'changed'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.ci_owner_nudges n
     WHERE n.critical_incident_id = p_incident_id
       AND n.nudged_at > now() - make_interval(hours => p_cooldown_hours)
  ) THEN
    RETURN QUERY SELECT 'cooldown'::text, NULL::timestamptz;
    RETURN;
  END IF;

  INSERT INTO public.notifications (recipient_id, kind, payload)
  VALUES (p_recipient_id, p_kind, p_payload);
  INSERT INTO public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
  VALUES (p_incident_id, p_nudged_by, p_recipient_id)
  RETURNING ci_owner_nudges.nudged_at INTO v_at;

  RETURN QUERY SELECT 'won'::text, v_at;
END;
$fn$;

COMMENT ON FUNCTION public.ci_commit_owner_nudge(uuid, uuid, uuid, int, text, jsonb) IS
  'Nudge owner, committed atomically: locks the incident row, refuses (gone / resolved / changed owner / cooldown) or writes the notification and the ci_owner_nudges row together and returns won + the log time. service_role only.';
REVOKE ALL ON FUNCTION public.ci_commit_owner_nudge(uuid, uuid, uuid, int, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ci_commit_owner_nudge(uuid, uuid, uuid, int, text, jsonb) TO service_role;
