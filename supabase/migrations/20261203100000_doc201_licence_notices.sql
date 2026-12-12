-- 201 Files licence notices (PR 2 of the licence chip design, docs/superpowers/specs/2026-11-14-doc201-licence-chip-design.md section 5.4;
-- plan docs/superpowers/plans/2026-11-14-doc201-licence-notices-pr2.md): the daily + "Notify now" notices for a guard whose security licence
-- is about to expire or has expired, to the guard and to the supervisor (HR when the guard has no reachable supervisor).
-- A per-recipient OUTBOX that copies the proven hard-copy promise outbox (20261109150100 section 5): SQL owns eligibility, cadence, routing
-- and the re-check at send time; the TypeScript runner only words the notices, applies the registry channel switches and sends email.
--
-- STAGES (PHT; p_today). expiring: p_today <= license_expiry_date <= p_today + 30 ("expires today" is still expiring). expired:
-- license_expiry_date < p_today. ELIGIBLE = an active employee (status NOT IN dismissed / backout / resigned / awol_permanent / deceased),
-- a stage applies, and NOT suppressed: a security_license record with pending_renewal_id IS NOT NULL OR a pending security_license
-- doc201_renewal_submissions row (the union of doc201_licence_due_rows: a markerless pending submission suppresses too).
--
-- AUDIENCES AND RECIPIENTS.
--   guard      the guard's own accounts (employees.user_id + linked_user_ids) with an active profile. One row per account x channel.
--   oversight  the supervisors of the guard's POOL: the detachment's permanently ASSIGNED supervisors (detachment_supervisors, not
--              permanently out, profile active; NO DAR-coverage supervisors), with the guard's OWN accounts removed (a supervisor with an
--              expired licence is never their own only overseer). A guard whose detachment has none left (or no detachment) goes to the
--              HR pool: the registry HR audience (active profiles: HR admin-tier, HR manager, super admin). HR in-app = ONE broadcast row
--              (recipient_user_id NULL, an admin_notifications row), HR email = one row per recipient. No HR recipient at all = nothing is
--              enqueued for that pool and the run reports hr_unreachable (degraded).
--   Supervisor in-app = supervisor_notifications, guard in-app = notifications, HR in-app = admin_notifications.
--
-- CADENCE (all by PHT DATE, never by timestamp: members carry delivered_day = the day deliver_in_app / email_result judged on, so cron
-- jitter never slips a week to 8 days). Key = (guard, audience, stage, licence date, pool); pool = the detachment of an oversight row, or
-- 'hr'; the guard audience has one pool. A key is HELD while a pending / sending row has it (nothing new is created for it).
--   expiring  once per key (a delivered, failed or terminally-suppressed row consumes it; a NEW licence date is a new key).
--   expired   again when the newest delivered_day of the key is <= p_today - 7 (or it was never delivered). A heads-up delivered on the
--             expiry date never delays the first expired notice (separate stage = separate key).
--   POOL CLOCK for oversight expired: one full line-up per pool a week (an outbox row with lineup = true lists every eligible expired guard
--   of the pool that no unsent row holds, and restarts every listed guard's clock). Between line-ups the pool gets a lineup = false row
--   listing only the guards individually due (new expiries, newly transferred-in guards); nobody else's clock moves. A failed row's
--   recipient is not retried before its key is due again: the key has no recipient and the pool's other accounts / channels were reached
--   (stated decision). If NO account was reached, nothing was delivered and the next daily run tries again.
--   MANUAL (Notify now): bypasses the 7 days and the once-per-licence-date rule, never a holding row, and is refused when ANY member of the
--   guard was delivered in the last 24 h (any stage / audience, by delivered_at). Manual oversight rows list only the ticked guards.
--
-- LIFECYCLE (the promise outbox's): enqueue -> claim (15-minute lease, fresh claim_token, attempts + 1; a lease that expired on the third
--   attempt fails with lease_expired) -> in-app: deliver_in_app (token fence + re-check of every member + inbox row + 'sent' in ONE
--   transaction); email: verify_claim right before sendEmail (re-checks, FREEZES the whole provider request on the first call and renews
--   the lease), then email_result sent | retry (next day 08:00 PHT, failed after the third attempt) or suppress for the runner's own
--   decisions. A reclaimed row's old worker is a no-op (stale_claim).
--   * The in-app notice is worded by TypeScript from the members it was given; deliver_in_app / verify_claim refuse with members_changed
--     when the surviving set differs from the given one (the runner re-reads and retries once), so the text always lists exactly the
--     delivered members. Members that no longer qualify are stamped dropped_reason ('ineligible' = renewal in review / licence no longer
--     due / stage changed after midnight; 'routing' = transferred, supervisor changed, recipient no longer valid).
--   * EMAIL PAYLOAD VERSIONING. The first verify freezes to / from / subject / html / member ids (email_payload, payload_version 1) and every
--     retry sends exactly that with the key doc201-licence-notice:<id>:v<version>. A later verify re-freezes (version + 1, a new key) only
--     when a frozen member is no longer eligible or the recipient's CURRENT profiles.email differs from the frozen address; an emptied
--     address is suppressed no_email; no frozen member valid = suppressed ineligible (checked before any re-freeze); a sender change never
--     re-freezes. Bounded cost: a crash after the provider accepted, followed by such a change, can mail twice; and the provider dedupes a
--     key for 24 h only, so a retry the next day after a crash can mail twice (stated in the PR).
-- LOCKS. enqueue takes ONE transaction advisory lock (hashtextextended('doc201_licence_notice', 0)) first, then judges and inserts; claim /
--   deliver / verify lock only their own outbox row. There are NO triggers and NO writer locks on employees or renewal tables: blocking
--   triggers there would invert the approval lock order (20261115100000 upserts the record before it locks the employee) and could deadlock
--   live approvals and employee edits.
-- SEND-TIME ELIGIBILITY GUARANTEE (stated, not hidden). deliver_in_app re-checks every member in the delivering transaction, in the
--   statement immediately before the inbox insert: a renewal or transfer committed BEFORE that statement suppresses / drops the member; one
--   committed in the same instant (between that statement and the delivery commit, milliseconds) can still be named once, and the next run
--   stops. Email keeps the single verify_claim -> sendEmail window.
-- DELIVERY DAY. context / deliver_in_app / verify_claim judge on the PHT date of the DATABASE clock whenever p_today is NULL (the runner
--   always passes NULL; only enqueue takes the runner's today); p_today exists for pgTAP time travel. enqueue raises 22023 stale_today when
--   p_today is older than max(batch_day) already in the outbox (a late worker carrying yesterday's date never re-judges today's rows);
--   rows stamped more than one day ahead of the database date are ignored by that guard (a bad caller cannot block real runs).
-- ACCESS. Both tables: RLS on, no policy, no session grant (service_role only). Every RPC is SECURITY DEFINER with a pinned search_path and
--   EXECUTE for service_role only; the helpers are INVOKER, service_role only. The scope check inside manual enqueue
--   (doc201_admin_can_view_section 'deployment', or a supervisor of the guard's detachment) is DEFENCE IN DEPTH only: the server actions
--   authorize first.
-- DEPLOY. After 20261130100000. The deployed app ignores the new tables until the PR 2 code ships. Production only on the owner's explicit go.
-- BACKOUT: DISABLE FIRST: UPDATE notification_registry SET enabled = false for the six doc201.licence_* rows (the sweep then enqueues
--   nothing); only if the list breaks, restore the 20261130100000 body of doc201_licence_due_rows; KEEP the tables (they are the
--   deduplication history).

-- 1. tables ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.doc201_licence_notice_outbox (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stage             text        NOT NULL,
  recipient_role    text        NOT NULL,
  recipient_user_id uuid        NULL,
  employee_id       uuid        NULL,
  detachment_id     uuid        NULL,
  channel           text        NOT NULL,
  batch_key         text        NOT NULL,
  batch_day         date        NOT NULL,
  state             text        NOT NULL DEFAULT 'pending',
  suppressed_reason text        NULL,
  claim_token       uuid        NULL,
  claimed_at        timestamptz NULL,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  attempts          int         NOT NULL DEFAULT 0,
  sent_at           timestamptz NULL,
  notification_id   uuid        NULL,
  email_payload     jsonb       NULL,
  payload_version   int         NOT NULL DEFAULT 0,
  lineup            boolean     NOT NULL DEFAULT false,
  last_error_code   text        NULL,
  created_by        uuid        NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT doc201_lcno_stage_chk    CHECK (stage IN ('expiring', 'expired')),
  CONSTRAINT doc201_lcno_role_chk     CHECK (recipient_role IN ('guard', 'supervisor', 'hr')),
  CONSTRAINT doc201_lcno_channel_chk  CHECK (channel IN ('in_app', 'email')),
  CONSTRAINT doc201_lcno_batch_chk    CHECK (batch_key ~ '^(cron:\d{4}-\d{2}-\d{2}:|manual:)[0-9a-f-]{36}$'),
  CONSTRAINT doc201_lcno_state_chk    CHECK (state IN ('pending', 'sending', 'sent', 'suppressed', 'failed')),
  CONSTRAINT doc201_lcno_reason_chk   CHECK (suppressed_reason IN ('ineligible', 'registry_off', 'email_suppressed', 'no_email')),
  CONSTRAINT doc201_lcno_error_chk    CHECK (last_error_code ~ '^[a-z0-9_]{1,40}$'),
  CONSTRAINT doc201_lcno_user_chk     CHECK ((recipient_user_id IS NULL) = (recipient_role = 'hr' AND channel = 'in_app')),
  CONSTRAINT doc201_lcno_employee_chk CHECK ((employee_id IS NOT NULL) = (recipient_role = 'guard')),
  CONSTRAINT doc201_lcno_det_chk      CHECK ((detachment_id IS NOT NULL) = (recipient_role = 'supervisor')),
  CONSTRAINT doc201_lcno_sent_chk     CHECK ((state = 'sent') = (sent_at IS NOT NULL)),
  CONSTRAINT doc201_lcno_supp_chk     CHECK ((state = 'suppressed') = (suppressed_reason IS NOT NULL)),
  CONSTRAINT doc201_lcno_lineup_chk   CHECK (NOT lineup OR (stage = 'expired' AND recipient_role IN ('supervisor', 'hr'))),
  CONSTRAINT doc201_lcno_key UNIQUE NULLS NOT DISTINCT (stage, recipient_role, recipient_user_id, employee_id, detachment_id, channel, batch_key)
);

COMMENT ON TABLE public.doc201_licence_notice_outbox IS
  'Outbox of the security-licence notices (expiring / expired), one row per recipient x channel x batch; the guards a row names are in doc201_licence_notice_members. Service-role / SECURITY DEFINER RPCs only: no policy, no session grant. employee_id and recipient_user_id carry no FK (deletes are never blocked).';
COMMENT ON COLUMN public.doc201_licence_notice_outbox.claim_token IS
  'Fresh uuid per claim (lease fencing): deliver / verify / result need state sending AND this token, so a reclaimed row''s old worker is a no-op.';
COMMENT ON COLUMN public.doc201_licence_notice_outbox.email_payload IS
  'The frozen provider request {to, from, subject, html, member_ids}; payload_version counts re-freezes (the idempotency key carries it).';
COMMENT ON COLUMN public.doc201_licence_notice_outbox.lineup IS
  'true = this oversight expired row lists the pool''s FULL weekly line-up (and restarts every listed guard''s clock); false = a short row of individually due guards, or a manual row.';

CREATE INDEX doc201_lcno_due_idx   ON public.doc201_licence_notice_outbox (next_attempt_at, id) WHERE state IN ('pending', 'sending');
CREATE INDEX doc201_lcno_batch_idx ON public.doc201_licence_notice_outbox (batch_key);
CREATE INDEX doc201_lcno_day_idx   ON public.doc201_licence_notice_outbox (batch_day);
CREATE INDEX doc201_lcno_lineup_idx ON public.doc201_licence_notice_outbox (id) WHERE lineup;

ALTER TABLE public.doc201_licence_notice_outbox ENABLE ROW LEVEL SECURITY;

-- table-grant-ok: doc201_licence_notice_outbox — an outbox read and written only by the SECURITY DEFINER notice RPCs and the licence-notice sweep via service_role; no policy, no session grant.
REVOKE ALL ON public.doc201_licence_notice_outbox FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_licence_notice_outbox TO service_role;
-- The identity sequence is granted to nobody: GENERATED ALWAYS inserts need no sequence privilege.

CREATE TABLE public.doc201_licence_notice_members (
  outbox_id           bigint      NOT NULL REFERENCES public.doc201_licence_notice_outbox (id) ON DELETE CASCADE,
  employee_id         uuid        NOT NULL,
  stage               text        NOT NULL,
  licence_expiry_date date        NOT NULL,
  license_generation  uuid        NULL,
  audience            text        NOT NULL,
  delivered_at        timestamptz NULL,
  delivered_day       date        NULL,
  dropped_reason      text        NULL,
  PRIMARY KEY (outbox_id, employee_id),
  CONSTRAINT doc201_lcnm_stage_chk    CHECK (stage IN ('expiring', 'expired')),
  CONSTRAINT doc201_lcnm_audience_chk CHECK (audience IN ('guard', 'oversight')),
  CONSTRAINT doc201_lcnm_dropped_chk  CHECK (dropped_reason IN ('ineligible', 'routing')),
  CONSTRAINT doc201_lcnm_day_chk      CHECK ((delivered_at IS NULL) = (delivered_day IS NULL))
);

COMMENT ON TABLE public.doc201_licence_notice_members IS
  'The guards one licence-notice outbox row names, with the licence date and generation they were judged on, the audience (guard = the guard''s own notice, oversight = supervisor / HR), delivery (delivered_at + the PHT delivered_day the cadence runs on) and why a member was dropped (ineligible | routing). The cadence pool of a member is its outbox row''s detachment_id (supervisor), ''hr'' (hr) or the guard itself (guard). Service role only.';

CREATE INDEX doc201_lcnm_guard_idx ON public.doc201_licence_notice_members (employee_id, audience, licence_expiry_date, delivered_day DESC);

ALTER TABLE public.doc201_licence_notice_members ENABLE ROW LEVEL SECURITY;

-- table-grant-ok: doc201_licence_notice_members — the member list of an outbox row, read and written only by the SECURITY DEFINER notice RPCs and the licence-notice sweep via service_role; no policy, no session grant.
REVOKE ALL ON public.doc201_licence_notice_members FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_licence_notice_members TO service_role;

-- 2. helpers (INVOKER, service_role only) -----------------------------------------------------------------------------------------------
-- Every account of an employee (user_id + linked_user_ids).
CREATE OR REPLACE FUNCTION public.doc201_licence_accounts(p_employee_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE((SELECT CASE WHEN e.user_id IS NULL THEN COALESCE(e.linked_user_ids, ARRAY[]::uuid[])
                               ELSE COALESCE(e.linked_user_ids, ARRAY[]::uuid[]) || e.user_id END
                     FROM public.employees e WHERE e.id = p_employee_id), ARRAY[]::uuid[])
$$;

COMMENT ON FUNCTION public.doc201_licence_accounts(uuid) IS 'Every account (user_id + linked_user_ids) of an employee; empty when the employee is unknown. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_accounts(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_accounts(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_licence_guard_users(p_employee_id uuid)
RETURNS TABLE (user_id uuid, email text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT DISTINCT pf.id, pf.email
    FROM unnest(public.doc201_licence_accounts(p_employee_id)) AS a(user_id)
    JOIN public.profiles pf ON pf.id = a.user_id AND pf.status = 'active'
$$;

COMMENT ON FUNCTION public.doc201_licence_guard_users(uuid) IS 'The guard''s own accounts with an active profile (user_id, current email). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_guard_users(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_guard_users(uuid) TO service_role;

-- The accounts of the PERMANENTLY ASSIGNED supervisors of a detachment (no DAR coverage): employees not permanently out, profile active.
CREATE OR REPLACE FUNCTION public.doc201_licence_supervisor_users(p_detachment_id uuid)
RETURNS TABLE (user_id uuid, email text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT DISTINCT pf.id, pf.email
    FROM public.detachment_supervisors ds
    JOIN public.employees se ON se.id = ds.employee_id
    CROSS JOIN LATERAL unnest(public.doc201_licence_accounts(se.id)) AS a(user_id)
    JOIN public.profiles pf ON pf.id = a.user_id AND pf.status = 'active'
   WHERE p_detachment_id IS NOT NULL AND ds.detachment_id = p_detachment_id
     AND (se.status IS NULL OR se.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))
$$;

COMMENT ON FUNCTION public.doc201_licence_supervisor_users(uuid) IS 'Accounts (user_id + linked_user_ids) of the permanently assigned supervisors of a detachment (detachment_supervisors; not permanently out; active profile; NO coverage supervisors) with their current email. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_supervisor_users(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_supervisor_users(uuid) TO service_role;

-- The registry HR audience: [{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"},{"t":"owner"}], active profiles.
CREATE OR REPLACE FUNCTION public.doc201_licence_hr_users()
RETURNS TABLE (user_id uuid, email text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT pf.id, pf.email
    FROM public.profiles pf
   WHERE pf.status = 'active'
     AND (('hr' = ANY (pf.admin_classifications) AND public.has_admin_tier_role(pf.roles))
          OR 'hr' = ANY (pf.manager_classifications)
          OR 'super_admin' = ANY (pf.roles))
$$;

COMMENT ON FUNCTION public.doc201_licence_hr_users() IS 'Active profiles of the registry HR audience: an HR admin-classification with an admin-tier role, an HR manager classification, or a super admin (user_id, current email). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_hr_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_hr_users() TO service_role;

-- The pool a guard's oversight notice goes to: the guard's detachment when it has a reachable supervisor (one that is not the guard's own
-- account), else NULL = the HR pool.
CREATE OR REPLACE FUNCTION public.doc201_licence_pool_detachment(p_employee_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT e.detachment_id
    FROM public.employees e
   WHERE e.id = p_employee_id AND e.detachment_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.doc201_licence_supervisor_users(e.detachment_id) su
                  WHERE NOT (su.user_id = ANY (public.doc201_licence_accounts(e.id))))
$$;

COMMENT ON FUNCTION public.doc201_licence_pool_detachment(uuid) IS 'The detachment whose supervisors get this guard''s oversight notice (it has a permanently assigned supervisor that is not the guard''s own account), else NULL = the HR pool. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_pool_detachment(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_pool_detachment(uuid) TO service_role;

-- Who the notices apply to on p_today: the stage, the licence date and its generation. NULL p_employee_ids = every guard.
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_eligible(p_today date, p_employee_ids uuid[] DEFAULT NULL)
RETURNS TABLE (employee_id uuid, stage text, licence_expiry_date date, license_generation uuid, detachment_id uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT e.id,
         CASE WHEN e.license_expiry_date < p_today THEN 'expired' ELSE 'expiring' END,
         e.license_expiry_date, e.license_generation, e.detachment_id
    FROM public.employees e
   WHERE p_today IS NOT NULL
     AND e.license_expiry_date IS NOT NULL
     AND e.license_expiry_date <= p_today + 30
     AND e.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
     AND (p_employee_ids IS NULL OR e.id = ANY (p_employee_ids))
     AND NOT EXISTS (
       SELECT 1 FROM public.employee_document_records pr
         JOIN public.document_types pdt ON pdt.id = pr.document_type_id
        WHERE pr.employee_id = e.id AND pdt.key = 'security_license' AND pr.pending_renewal_id IS NOT NULL)
     AND NOT EXISTS (
       SELECT 1 FROM public.doc201_renewal_submissions s
         JOIN public.document_types sdt ON sdt.id = s.document_type_id
        WHERE s.employee_id = e.id AND sdt.key = 'security_license' AND s.status = 'pending')
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_eligible(date, uuid[]) IS 'Guards a licence notice applies to on p_today (PHT): active, licence expired or expiring within 30 days (expires today = expiring), and no renewal in review (a pending security_license submission OR a record marker). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_eligible(date, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_eligible(date, uuid[]) TO service_role;

-- The re-check of an outbox row's participating members (dropped_reason IS NULL) on the delivery day (p_today NULL = the PHT date of the
-- database clock): 'ineligible' (no longer eligible with the same stage, licence date and generation) or 'routing' (the recipient is no
-- longer a valid recipient for the guard).
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_valid_members(p_outbox_id bigint, p_today date)
RETURNS TABLE (employee_id uuid, valid boolean, reason text)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH o AS (
    SELECT * FROM public.doc201_licence_notice_outbox WHERE id = p_outbox_id
  ),
  d AS (SELECT COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date) AS today),
  m AS (
    SELECT x.* FROM public.doc201_licence_notice_members x WHERE x.outbox_id = p_outbox_id AND x.dropped_reason IS NULL
  ),
  el AS (
    SELECT e.* FROM public.doc201_licence_notice_eligible((SELECT today FROM d), (SELECT COALESCE(array_agg(m.employee_id), ARRAY[]::uuid[]) FROM m)) e
  ),
  r AS (
    SELECT m.employee_id,
           (el.employee_id IS NOT NULL) AS elig,
           COALESCE(CASE o.recipient_role
             WHEN 'guard' THEN EXISTS (SELECT 1 FROM public.doc201_licence_guard_users(m.employee_id) gu WHERE gu.user_id = o.recipient_user_id)
             WHEN 'supervisor' THEN (SELECT pe.detachment_id IS NOT DISTINCT FROM o.detachment_id FROM public.employees pe WHERE pe.id = m.employee_id)
                                    AND EXISTS (SELECT 1 FROM public.doc201_licence_supervisor_users(o.detachment_id) su WHERE su.user_id = o.recipient_user_id)
                                    AND NOT (o.recipient_user_id = ANY (public.doc201_licence_accounts(m.employee_id)))
             ELSE public.doc201_licence_pool_detachment(m.employee_id) IS NULL
                  AND (o.recipient_user_id IS NULL OR EXISTS (SELECT 1 FROM public.doc201_licence_hr_users() h WHERE h.user_id = o.recipient_user_id))
           END, false) AS routed
      FROM m
      CROSS JOIN o
      LEFT JOIN el ON el.employee_id = m.employee_id AND el.stage = m.stage AND el.licence_expiry_date = m.licence_expiry_date
                  AND el.license_generation IS NOT DISTINCT FROM m.license_generation
  )
  SELECT r.employee_id,
         (r.elig AND r.routed),
         CASE WHEN NOT r.elig THEN 'ineligible' WHEN NOT r.routed THEN 'routing' END
    FROM r
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_valid_members(bigint, date) IS 'Re-checks the participating members of an outbox row on the delivery day (NULL = the PHT date of the database clock): valid, or ineligible (renewal in review / licence not due / stage changed) or routing (transferred, supervisor changed, recipient not valid any more). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_valid_members(bigint, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_valid_members(bigint, date) TO service_role;

-- Per ticked guard of one batch (Notify now). Judged only from the guard's own members that still participate (not dropped; for a frozen
-- email row the guard is in the frozen member ids). First match wins: sent (a participating member has delivered_at), queued (an unsent row),
-- failed, not_eligible (nothing participates and one was dropped ineligible), not_sent (everything else: dropped routing, registry off, no
-- email). A dropped guard never inherits a shared row's state.
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_batch_outcome(p_batch_key text)
RETURNS TABLE (employee_id uuid, status text, guard_delivered boolean, oversight_delivered boolean)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH mm AS (
    SELECT m.employee_id, m.audience, m.delivered_at, m.dropped_reason, o.state,
           (m.dropped_reason IS NULL AND (o.email_payload IS NULL OR (o.email_payload -> 'member_ids') ? (m.employee_id)::text)) AS part
      FROM public.doc201_licence_notice_members m
      JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
     WHERE o.batch_key = p_batch_key
  )
  SELECT mm.employee_id,
         CASE WHEN bool_or(mm.part AND mm.delivered_at IS NOT NULL) THEN 'sent'
              WHEN bool_or(mm.part AND mm.state IN ('pending', 'sending')) THEN 'queued'
              WHEN bool_or(mm.part AND mm.state = 'failed') THEN 'failed'
              WHEN NOT bool_or(mm.part) AND bool_or(mm.dropped_reason = 'ineligible') THEN 'not_eligible'
              ELSE 'not_sent' END,
         COALESCE(bool_or(mm.part AND mm.delivered_at IS NOT NULL AND mm.audience = 'guard'), false),
         COALESCE(bool_or(mm.part AND mm.delivered_at IS NOT NULL AND mm.audience = 'oversight'), false)
    FROM mm
   GROUP BY mm.employee_id
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_batch_outcome(text) IS 'Per guard of one batch: sent | queued | failed | not_eligible | not_sent, plus whether the guard''s own account and the supervisor / HR were reached. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_batch_outcome(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_batch_outcome(text) TO service_role;

-- 3. enqueue ----------------------------------------------------------------------------------------------------------------------------
-- p_channels: {"guard":{"expiring":["in_app","email"],"expired":[...]},"supervisor":{...},"hr":{...}}; a missing / empty list = that
-- (role, stage) is off: no rows, no cadence consumed. Cron: p_actor, p_employee_ids and p_batch_key NULL (the key is cron:<day>:<uuid>).
-- Manual (Notify now): p_actor, 1..50 p_employee_ids and a manual:<uuid> p_batch_key. Returns {rows, members, dropped_members,
-- suppressed_rows, hr_unreachable, results[{employee_id, status}]} (results only for manual).
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_enqueue(
  p_today        date,
  p_channels     jsonb,
  p_actor        uuid DEFAULT NULL,
  p_employee_ids uuid[] DEFAULT NULL,
  p_batch_key    text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '120s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_manual     boolean := (p_actor IS NOT NULL OR p_employee_ids IS NOT NULL OR p_batch_key IS NOT NULL);
  v_db_today   date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_key        text;
  v_max        date;
  v_chan       jsonb;
  v_scope      uuid[] := NULL;
  v_results    jsonb := '[]'::jsonb;
  v_dropped    int := 0;
  v_supp       int := 0;
  v_n          int;
  v_rows       int := 0;
  v_members    int := 0;
  v_hr_n       int;
  v_hr_unreach int := 0;
  v_recent     uuid[] := ARRAY[]::uuid[];
  v_row        record;
BEGIN
  IF p_today IS NULL THEN RAISE EXCEPTION 'doc201_licence_notice_enqueue: p_today is required' USING ERRCODE = '22023'; END IF;
  IF p_channels IS NULL OR jsonb_typeof(p_channels) <> 'object' THEN
    RAISE EXCEPTION 'doc201_licence_notice_enqueue: p_channels must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF v_manual THEN
    IF p_actor IS NULL OR p_employee_ids IS NULL OR cardinality(p_employee_ids) NOT BETWEEN 1 AND 50
       OR p_batch_key IS NULL OR p_batch_key !~ '^manual:[0-9a-f-]{36}$' THEN
      RAISE EXCEPTION 'doc201_licence_notice_enqueue: a manual call needs an actor, 1..50 guard ids and a manual:<uuid> batch key' USING ERRCODE = '22023';
    END IF;
    v_key := p_batch_key;
  ELSE
    v_key := 'cron:' || p_today::text || ':' || gen_random_uuid()::text;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('doc201_licence_notice', 0));

  -- a late worker carrying yesterday's date must not re-judge today's rows; a far-future batch_day (a bad caller) is ignored
  SELECT max(o.batch_day) INTO v_max FROM public.doc201_licence_notice_outbox o WHERE o.batch_day <= v_db_today + 1;
  IF v_max IS NOT NULL AND p_today < v_max THEN
    RAISE EXCEPTION 'doc201_licence_notice_enqueue: stale_today' USING ERRCODE = '22023';
  END IF;

  -- (a) re-check every member of the unsent rows (frozen email rows are left to verify_claim); rows left with no member are suppressed
  FOR v_row IN
    SELECT o.id FROM public.doc201_licence_notice_outbox o
     WHERE o.state IN ('pending', 'sending') AND o.email_payload IS NULL
     ORDER BY o.id
       FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.doc201_licence_notice_members m
       SET dropped_reason = vm.reason
      FROM public.doc201_licence_notice_valid_members(v_row.id, p_today) vm
     WHERE m.outbox_id = v_row.id AND m.employee_id = vm.employee_id AND NOT vm.valid;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_dropped := v_dropped + v_n;
    IF NOT EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m WHERE m.outbox_id = v_row.id AND m.dropped_reason IS NULL) THEN
      UPDATE public.doc201_licence_notice_outbox
         SET state = 'suppressed', suppressed_reason = 'ineligible', updated_at = now()
       WHERE id = v_row.id;
      v_supp := v_supp + 1;
    END IF;
  END LOOP;

  -- the channel switches as (role, stage, channel) triples
  SELECT COALESCE(jsonb_agg(DISTINCT jsonb_build_object('role', r.role, 'stage', s.stage, 'channel', c.channel)), '[]'::jsonb)
    INTO v_chan
    FROM (VALUES ('guard'), ('supervisor'), ('hr')) r(role)
    CROSS JOIN (VALUES ('expiring'), ('expired')) s(stage)
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(p_channels #> ARRAY[r.role, s.stage]) = 'array' THEN p_channels #> ARRAY[r.role, s.stage] ELSE '[]'::jsonb END) c(channel)
   WHERE c.channel IN ('in_app', 'email');

  -- manual: the per-guard verdict before anything is inserted (the 24 h rule is NOT judged here: the insert statement judges it, in the SAME
  -- snapshot as the held-row check, because a delivery committing between two statements must not slip a second notice through)
  IF v_manual THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', s.id, 'status', s.status) ORDER BY s.ord), '[]'::jsonb),
           COALESCE(array_agg(s.id) FILTER (WHERE s.status = 'ok'), ARRAY[]::uuid[])
      INTO v_results, v_scope
      FROM (
        SELECT i.id, i.ord,
               CASE
                 WHEN e.id IS NULL
                   OR NOT (public.doc201_admin_can_view_section(p_actor, 'deployment')
                           OR (e.detachment_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.doc201_licence_supervisor_users(e.detachment_id) su WHERE su.user_id = p_actor)))
                   THEN 'out_of_scope'
                 WHEN el.employee_id IS NULL THEN 'not_eligible'
                 WHEN NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(v_chan) x(role text, stage text, channel text)
                                   WHERE x.stage = el.stage AND x.role IN ('guard', CASE WHEN public.doc201_licence_pool_detachment(e.id) IS NULL THEN 'hr' ELSE 'supervisor' END))
                   THEN 'disabled'
                 ELSE 'ok'
               END AS status
          FROM (SELECT u.id, min(u.ord) AS ord FROM unnest(p_employee_ids) WITH ORDINALITY AS u(id, ord) GROUP BY u.id) i
          LEFT JOIN public.employees e ON e.id = i.id
          LEFT JOIN public.doc201_licence_notice_eligible(p_today, p_employee_ids) el ON el.employee_id = i.id
      ) s;
  END IF;

  SELECT count(*) INTO v_hr_n FROM public.doc201_licence_hr_users();

  IF NOT v_manual OR cardinality(v_scope) > 0 THEN
    WITH
    chan AS (
      SELECT DISTINCT x.role, x.stage, x.channel FROM jsonb_to_recordset(v_chan) x(role text, stage text, channel text)
    ),
    g AS (
      SELECT el.employee_id, el.stage, el.licence_expiry_date, el.license_generation,
             public.doc201_licence_pool_detachment(el.employee_id) AS pool_det
        FROM public.doc201_licence_notice_eligible(p_today, v_scope) el
    ),
    cand AS (
      SELECT g.*, 'guard'::text AS audience, 'guard'::text AS pool_key FROM g
      UNION ALL
      SELECT g.*, 'oversight'::text, COALESCE(g.pool_det::text, 'hr') FROM g
    ),
    hist AS (
      SELECT m.employee_id, m.audience, m.stage, m.licence_expiry_date,
             CASE WHEN m.audience = 'guard' THEN 'guard' WHEN o.recipient_role = 'hr' THEN 'hr' ELSE o.detachment_id::text END AS pool_key,
             bool_or(o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL) AS held,
             bool_or(m.dropped_reason IS NULL AND (m.delivered_day IS NOT NULL OR o.state IN ('failed', 'suppressed'))) AS consumed,
             max(m.delivered_day) AS last_day
        FROM public.doc201_licence_notice_members m
        JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
       WHERE m.employee_id IN (SELECT g.employee_id FROM g)
       GROUP BY 1, 2, 3, 4, 5
    ),
    pstate AS (
      SELECT COALESCE(o.detachment_id::text, 'hr') AS pool_key,
             COALESCE(bool_or(m.delivered_day > p_today - 7), false) AS recent,
             COALESCE(bool_or(o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL), false) AS unsent
        FROM public.doc201_licence_notice_outbox o
        JOIN public.doc201_licence_notice_members m ON m.outbox_id = o.id
       WHERE o.lineup
       GROUP BY 1
    ),
    keyed AS (
      SELECT c.*, COALESCE(h.held, false) AS held, COALESCE(h.consumed, false) AS consumed, h.last_day,
             (NOT v_manual AND c.audience = 'oversight' AND c.stage = 'expired'
              AND NOT COALESCE(ps.recent, false) AND NOT COALESCE(ps.unsent, false)) AS lineup_due
        FROM cand c
        LEFT JOIN hist h ON h.employee_id = c.employee_id AND h.audience = c.audience AND h.stage = c.stage
                        AND h.licence_expiry_date = c.licence_expiry_date AND h.pool_key = c.pool_key
        LEFT JOIN pstate ps ON ps.pool_key = c.pool_key
    ),
    recent AS (
      -- the 24 h rule of a manual call, per guard (any audience): evaluated in this statement's snapshot, next to `held`
      SELECT DISTINCT m.employee_id FROM public.doc201_licence_notice_members m
       WHERE v_manual AND m.delivered_at > now() - interval '24 hours' AND m.employee_id IN (SELECT g.employee_id FROM g)
    ),
    picked AS (
      SELECT k.employee_id, k.stage, k.licence_expiry_date, k.license_generation, k.audience, k.pool_det, k.lineup_due AS lineup
        FROM keyed k
       WHERE NOT k.held
         AND NOT EXISTS (SELECT 1 FROM recent r WHERE r.employee_id = k.employee_id)
         AND (v_manual
              OR (k.stage = 'expiring' AND NOT k.consumed)
              OR (k.stage = 'expired' AND (k.lineup_due OR k.last_day IS NULL OR k.last_day <= p_today - 7)))
    ),
    pm AS (
      SELECT p.* FROM picked p WHERE NOT (p.audience = 'oversight' AND p.pool_det IS NULL AND v_hr_n = 0)
    ),
    r_guard AS (
      SELECT pm.stage, 'guard'::text AS role, gu.user_id, pm.employee_id AS emp, NULL::uuid AS det, c.channel, false AS lineup
        FROM pm
        CROSS JOIN LATERAL public.doc201_licence_guard_users(pm.employee_id) gu
        JOIN chan c ON c.role = 'guard' AND c.stage = pm.stage
       WHERE pm.audience = 'guard'
    ),
    r_sup AS (
      SELECT x.stage, 'supervisor'::text, su.user_id, NULL::uuid, x.pool_det, c.channel, x.lineup
        FROM (SELECT pm.stage, pm.pool_det, bool_or(pm.lineup) AS lineup FROM pm WHERE pm.audience = 'oversight' AND pm.pool_det IS NOT NULL GROUP BY 1, 2) x
        CROSS JOIN LATERAL public.doc201_licence_supervisor_users(x.pool_det) su
        JOIN chan c ON c.role = 'supervisor' AND c.stage = x.stage
       WHERE EXISTS (SELECT 1 FROM pm
                      WHERE pm.audience = 'oversight' AND pm.pool_det = x.pool_det AND pm.stage = x.stage
                        AND NOT (su.user_id = ANY (public.doc201_licence_accounts(pm.employee_id))))
    ),
    hr_pool AS (
      SELECT pm.stage, bool_or(pm.lineup) AS lineup FROM pm WHERE pm.audience = 'oversight' AND pm.pool_det IS NULL GROUP BY 1
    ),
    r_hr AS (
      SELECT x.stage, 'hr'::text, NULL::uuid, NULL::uuid, NULL::uuid, 'in_app'::text, x.lineup
        FROM hr_pool x JOIN chan c ON c.role = 'hr' AND c.stage = x.stage AND c.channel = 'in_app'
      UNION ALL
      SELECT x.stage, 'hr'::text, hu.user_id, NULL::uuid, NULL::uuid, 'email'::text, x.lineup
        FROM hr_pool x
        CROSS JOIN LATERAL public.doc201_licence_hr_users() hu
        JOIN chan c ON c.role = 'hr' AND c.stage = x.stage AND c.channel = 'email'
    ),
    rows_all AS (
      SELECT * FROM r_guard UNION ALL SELECT * FROM r_sup UNION ALL SELECT * FROM r_hr
    ),
    ins_o AS (
      INSERT INTO public.doc201_licence_notice_outbox AS n
        (stage, recipient_role, recipient_user_id, employee_id, detachment_id, channel, batch_key, batch_day, lineup, created_by)
      SELECT DISTINCT r.stage, r.role, r.user_id, r.emp, r.det, r.channel, v_key, p_today, r.lineup, p_actor FROM rows_all r
      RETURNING n.id, n.stage, n.recipient_role, n.recipient_user_id, n.employee_id, n.detachment_id
    ),
    ins_m AS (
      INSERT INTO public.doc201_licence_notice_members (outbox_id, employee_id, stage, licence_expiry_date, license_generation, audience)
      SELECT o.id, pm.employee_id, pm.stage, pm.licence_expiry_date, pm.license_generation, pm.audience
        FROM ins_o o
        JOIN pm ON pm.stage = o.stage
               AND ((o.recipient_role = 'guard' AND pm.audience = 'guard' AND pm.employee_id = o.employee_id)
                 OR (o.recipient_role = 'supervisor' AND pm.audience = 'oversight' AND pm.pool_det = o.detachment_id
                     AND NOT (o.recipient_user_id = ANY (public.doc201_licence_accounts(pm.employee_id))))
                 OR (o.recipient_role = 'hr' AND pm.audience = 'oversight' AND pm.pool_det IS NULL))
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM ins_o),
           (SELECT count(*) FROM ins_m),
           (SELECT count(DISTINCT p.employee_id) FROM picked p
             WHERE p.audience = 'oversight' AND p.pool_det IS NULL AND v_hr_n = 0
               AND EXISTS (SELECT 1 FROM chan c WHERE c.role = 'hr' AND c.stage = p.stage)),
           (SELECT COALESCE(array_agg(r.employee_id), ARRAY[]::uuid[]) FROM recent r)
      INTO v_rows, v_members, v_hr_unreach, v_recent;
  END IF;

  IF v_manual THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', r.item ->> 'employee_id',
             'status', CASE
               WHEN r.item ->> 'status' <> 'ok' THEN r.item ->> 'status'
               WHEN EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
                             WHERE o.batch_key = v_key AND m.employee_id = (r.item ->> 'employee_id')::uuid) THEN 'queued'
               WHEN (r.item ->> 'employee_id')::uuid = ANY (v_recent) THEN 'recently_sent'
               WHEN EXISTS (SELECT 1 FROM public.doc201_licence_notice_members m JOIN public.doc201_licence_notice_outbox o ON o.id = m.outbox_id
                             WHERE o.state IN ('pending', 'sending') AND m.dropped_reason IS NULL AND m.employee_id = (r.item ->> 'employee_id')::uuid) THEN 'already_queued'
               ELSE 'no_recipient' END) ORDER BY r.ord), '[]'::jsonb)
      INTO v_results
      FROM jsonb_array_elements(v_results) WITH ORDINALITY AS r(item, ord);
  END IF;

  RETURN jsonb_build_object('rows', v_rows, 'members', v_members, 'dropped_members', v_dropped, 'suppressed_rows', v_supp,
                            'hr_unreachable', v_hr_unreach, 'results', CASE WHEN v_manual THEN v_results ELSE '[]'::jsonb END);
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) IS
  'Judges eligibility, cadence (by PHT date) and routing and writes the outbox rows + members of one batch, under one advisory lock. Cron: no actor / ids / key. Manual (Notify now): actor + 1..50 guard ids + a manual:<uuid> key, scope-checked per guard (defence in depth), bypasses the 7-day cadence but never a holding row or the 24 h rule (both judged in the insert statement''s own snapshot, so a delivery committing mid-call cannot slip a second notice through); returns per-guard results. First re-checks the unsent rows (dropping members that no longer qualify). Raises 22023 stale_today when p_today is older than the newest batch_day. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_enqueue(date, jsonb, uuid, uuid[], text) TO service_role;

-- 4. claim ------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_claim(p_limit int, p_batch_key text DEFAULT NULL)
RETURNS TABLE (id bigint, stage text, recipient_role text, recipient_user_id uuid, employee_id uuid, detachment_id uuid,
               channel text, batch_key text, attempts int, claim_token uuid, lineup boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'doc201_licence_notice_claim: limit must be 1..500' USING ERRCODE = '22023';
  END IF;

  -- a lease that expired on the last allowed attempt is not reclaimed forever: it fails with a constant code
  UPDATE public.doc201_licence_notice_outbox n
     SET state = 'failed', last_error_code = 'lease_expired', updated_at = now()
   WHERE n.state = 'sending' AND n.claimed_at < now() - interval '15 minutes' AND n.attempts >= 3;

  RETURN QUERY
  WITH cand AS (
    SELECT t.id
      FROM public.doc201_licence_notice_outbox t
     WHERE ((t.state = 'pending' AND t.next_attempt_at <= now())
         OR (t.state = 'sending' AND t.claimed_at < now() - interval '15 minutes'))
       AND (p_batch_key IS NULL OR t.batch_key = p_batch_key)
     ORDER BY t.next_attempt_at, t.id
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.doc201_licence_notice_outbox n
     SET state = 'sending', claimed_at = now(), claim_token = gen_random_uuid(), attempts = n.attempts + 1, updated_at = now()
    FROM cand
   WHERE n.id = cand.id
  RETURNING n.id, n.stage, n.recipient_role, n.recipient_user_id, n.employee_id, n.detachment_id, n.channel, n.batch_key, n.attempts, n.claim_token, n.lineup;
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_claim(int, text) IS
  'Claims up to p_limit due outbox rows (pending and due, or sending with an expired 15-minute lease), optionally only one batch: FOR UPDATE SKIP LOCKED, fresh claim_token, attempts + 1. Overlapping workers get disjoint rows; an expired lease on the third attempt fails with lease_expired. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_claim(int, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_claim(int, text) TO service_role;

-- 5. context: the facts the runner words the notice from --------------------------------------------------------------------------------
-- members = ONLY the members valid now (valid_members on the delivery day), ordered by licence date, name, id.
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_context(p_ids bigint[], p_today date DEFAULT NULL)
RETURNS TABLE (id bigint, recipient_name text, recipient_email text, detachment_name text, email_payload jsonb, payload_version int, members jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT o.id, pf.full_name, pf.email,
         CASE o.recipient_role
           WHEN 'supervisor' THEN (SELECT d.name FROM public.detachments d WHERE d.id = o.detachment_id)
           WHEN 'guard' THEN (SELECT d.name FROM public.employees ge JOIN public.detachments d ON d.id = ge.detachment_id WHERE ge.id = o.employee_id)
         END,
         o.email_payload, o.payload_version,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'employee_id', e.id, 'guard_name', e.full_name, 'guard_code', e.guard_code, 'detachment_name', gd.name,
                    'licence_expiry_date', m.licence_expiry_date, 'stage', m.stage)
                  ORDER BY m.licence_expiry_date, e.full_name, e.id)
             FROM public.doc201_licence_notice_valid_members(o.id, p_today) vm
             JOIN public.doc201_licence_notice_members m ON m.outbox_id = o.id AND m.employee_id = vm.employee_id
             JOIN public.employees e ON e.id = m.employee_id
             LEFT JOIN public.detachments gd ON gd.id = e.detachment_id
            WHERE vm.valid
         ), '[]'::jsonb)
    FROM public.doc201_licence_notice_outbox o
    LEFT JOIN public.profiles pf ON pf.id = o.recipient_user_id
   WHERE o.id = ANY (COALESCE(p_ids, ARRAY[]::bigint[]))
   ORDER BY o.id
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_context(bigint[], date) IS
  'The facts to word a claimed notice: recipient name / email, the detachment, the frozen email payload and its version, and the members that are valid now (guard name, code, detachment, licence date, stage). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_context(bigint[], date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_context(bigint[], date) TO service_role;

-- 6. in-app delivery --------------------------------------------------------------------------------------------------------------------
-- Statuses: sent | already_sent | suppressed | members_changed | stale_claim | not_found | wrong_channel | invalid. One transaction: row lock,
-- token fence, the re-check of every member on the delivery day, the comparison with the members the text was worded for, the inbox row
-- (notifications for a guard, supervisor_notifications for a supervisor, ONE admin_notifications row for HR) and the 'sent' stamp.
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_deliver_in_app(
  p_id         bigint,
  p_token      uuid,
  p_title      text,
  p_body       text,
  p_href       text,
  p_member_ids uuid[],
  p_today      date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_n       public.doc201_licence_notice_outbox%ROWTYPE;
  v_today   date := COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_valid   uuid[];
  v_given   uuid[];
  v_det     uuid;
  v_nid     uuid;
  v_kind    text;
  v_prio    text;
  v_payload jsonb;
BEGIN
  IF p_id IS NULL OR p_token IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'reason', 'missing_argument'); END IF;
  SELECT * INTO v_n FROM public.doc201_licence_notice_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  IF v_n.channel <> 'in_app' THEN RETURN jsonb_build_object('status', 'wrong_channel'); END IF;
  IF v_n.state = 'sent' THEN
    -- the worker that sent it asking again gets the same id; a reclaimed row's OLD worker (another token) is a no-op
    IF v_n.claim_token IS DISTINCT FROM p_token THEN RETURN jsonb_build_object('status', 'stale_claim'); END IF;
    RETURN jsonb_build_object('status', 'already_sent', 'notification_id', v_n.notification_id);
  END IF;
  IF v_n.state <> 'sending' OR v_n.claim_token IS DISTINCT FROM p_token THEN
    RETURN jsonb_build_object('status', 'stale_claim');   -- reclaimed by another worker, suppressed, or never claimed: a no-op
  END IF;
  IF p_title IS NULL OR btrim(p_title) = '' OR char_length(p_title) > 200 OR char_length(COALESCE(p_body, '')) > 2000
     OR (p_href IS NOT NULL AND (p_href !~ '^/[^/]' OR char_length(p_href) > 300)) THEN
    RETURN jsonb_build_object('status', 'invalid', 'reason', 'title_body_or_href');
  END IF;

  -- the eligibility re-check, in the statement right before the inbox insert (see the header for the stated bound)
  UPDATE public.doc201_licence_notice_members m
     SET dropped_reason = vm.reason
    FROM public.doc201_licence_notice_valid_members(p_id, v_today) vm
   WHERE m.outbox_id = p_id AND m.employee_id = vm.employee_id AND NOT vm.valid;
  SELECT array_agg(m.employee_id ORDER BY m.employee_id) INTO v_valid
    FROM public.doc201_licence_notice_members m WHERE m.outbox_id = p_id AND m.dropped_reason IS NULL;
  IF v_valid IS NULL THEN
    UPDATE public.doc201_licence_notice_outbox SET state = 'suppressed', suppressed_reason = 'ineligible', updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('status', 'suppressed', 'reason', 'ineligible');
  END IF;
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::uuid[]) INTO v_given FROM unnest(COALESCE(p_member_ids, ARRAY[]::uuid[])) x;
  IF v_given IS DISTINCT FROM v_valid THEN
    RETURN jsonb_build_object('status', 'members_changed');
  END IF;

  v_prio := CASE v_n.stage WHEN 'expired' THEN 'high' ELSE 'medium' END;
  v_payload := jsonb_build_object('title', p_title, 'body', COALESCE(p_body, ''), 'href', p_href, 'notice_id', v_n.id, 'stage', v_n.stage,
                                  'employee_ids', to_jsonb(v_valid), 'source', CASE WHEN v_n.batch_key LIKE 'manual:%' THEN 'manual' ELSE 'cron' END);
  IF v_n.recipient_role = 'guard' THEN
    SELECT e.detachment_id INTO v_det FROM public.employees e WHERE e.id = v_n.employee_id;
    INSERT INTO public.notifications (recipient_id, kind, related_guard_id, related_detachment_id, payload)
    VALUES (v_n.recipient_user_id, 'doc201.licence_' || v_n.stage, v_n.employee_id, v_det, v_payload)
    RETURNING id INTO v_nid;
  ELSIF v_n.recipient_role = 'supervisor' THEN
    INSERT INTO public.supervisor_notifications (recipient_user_id, kind, priority, detachment_id, title, body, payload)
    VALUES (v_n.recipient_user_id, 'doc201.licence_' || v_n.stage, v_prio, v_n.detachment_id, p_title, COALESCE(p_body, ''),
            v_payload || jsonb_build_object('detachment_id', v_n.detachment_id))
    RETURNING id INTO v_nid;
  ELSE
    v_kind := 'doc201.licence_' || v_n.stage || '_no_supervisor';
    INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, payload)
    VALUES (v_kind, v_prio, p_title, COALESCE(p_body, ''), 'employees', CASE WHEN cardinality(v_valid) = 1 THEN v_valid[1] END, v_payload)
    RETURNING id INTO v_nid;
  END IF;

  UPDATE public.doc201_licence_notice_outbox
     SET state = 'sent', sent_at = now(), notification_id = v_nid, last_error_code = NULL, updated_at = now()
   WHERE id = p_id;
  UPDATE public.doc201_licence_notice_members SET delivered_at = now(), delivered_day = v_today WHERE outbox_id = p_id AND dropped_reason IS NULL;
  RETURN jsonb_build_object('status', 'sent', 'notification_id', v_nid);
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_deliver_in_app(bigint, uuid, text, text, text, uuid[], date) IS
  'Delivers an in-app licence notice in ONE transaction: needs state sending + the claim token (else stale_claim), re-checks every member on the delivery day (NULL p_today = the database PHT date), refuses with members_changed when the survivors differ from the members the text was worded for (the dropped ones are stamped), inserts the inbox row (notifications / supervisor_notifications / one admin_notifications) and stamps sent, notification_id and the survivors'' delivered_at / delivered_day. Already sent: returns the same notification_id. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_deliver_in_app(bigint, uuid, text, text, text, uuid[], date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_deliver_in_app(bigint, uuid, text, text, text, uuid[], date) TO service_role;

-- 7. verify before sendEmail ------------------------------------------------------------------------------------------------------------
-- Returns {status: ok | members_changed | suppressed | stale_claim, payload: {to, from, subject, html, member_ids}, idempotency_key}. See the
-- header (EMAIL PAYLOAD VERSIONING). A true ok renews the lease from now, so the send that follows is covered by a fresh 15 minutes.
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_verify_claim(
  p_id         bigint,
  p_token      uuid,
  p_member_ids uuid[],
  p_payload    jsonb,
  p_today      date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '60s'
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_n       public.doc201_licence_notice_outbox%ROWTYPE;
  v_today   date := COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_email   text;
  v_valid   uuid[];
  v_given   uuid[];
  v_frozen  uuid[];
  v_new     jsonb;
  v_ver     int;
BEGIN
  IF p_id IS NULL OR p_token IS NULL THEN RETURN jsonb_build_object('status', 'stale_claim'); END IF;
  SELECT * INTO v_n FROM public.doc201_licence_notice_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR v_n.channel <> 'email' OR v_n.state <> 'sending' OR v_n.claim_token IS DISTINCT FROM p_token
     OR v_n.claimed_at IS NULL OR v_n.claimed_at < now() - interval '15 minutes' THEN
    RETURN jsonb_build_object('status', 'stale_claim');
  END IF;

  SELECT pf.email INTO v_email FROM public.profiles pf WHERE pf.id = v_n.recipient_user_id;
  IF v_email IS NULL OR btrim(v_email) = '' THEN
    UPDATE public.doc201_licence_notice_outbox SET state = 'suppressed', suppressed_reason = 'no_email', updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('status', 'suppressed', 'reason', 'no_email');
  END IF;

  UPDATE public.doc201_licence_notice_members m
     SET dropped_reason = vm.reason
    FROM public.doc201_licence_notice_valid_members(p_id, v_today) vm
   WHERE m.outbox_id = p_id AND m.employee_id = vm.employee_id AND NOT vm.valid;
  SELECT array_agg(m.employee_id ORDER BY m.employee_id) INTO v_valid
    FROM public.doc201_licence_notice_members m WHERE m.outbox_id = p_id AND m.dropped_reason IS NULL;
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::uuid[]) INTO v_given FROM unnest(COALESCE(p_member_ids, ARRAY[]::uuid[])) x;

  IF v_n.email_payload IS NOT NULL THEN
    SELECT COALESCE(array_agg(x::uuid ORDER BY x::uuid), ARRAY[]::uuid[]) INTO v_frozen FROM jsonb_array_elements_text(v_n.email_payload -> 'member_ids') x;
    IF v_valid IS NULL OR NOT (v_frozen && v_valid) THEN
      -- no frozen member qualifies any more: nothing is sent (checked before any re-freeze)
      UPDATE public.doc201_licence_notice_outbox SET state = 'suppressed', suppressed_reason = 'ineligible', updated_at = now() WHERE id = p_id;
      RETURN jsonb_build_object('status', 'suppressed', 'reason', 'ineligible');
    END IF;
    IF v_frozen <@ v_valid AND lower(btrim(v_n.email_payload ->> 'to')) = lower(btrim(v_email)) THEN
      UPDATE public.doc201_licence_notice_outbox SET claimed_at = now(), updated_at = now() WHERE id = p_id;
      RETURN jsonb_build_object('status', 'ok', 'payload', v_n.email_payload,
                                'idempotency_key', 'doc201-licence-notice:' || p_id || ':v' || v_n.payload_version);
    END IF;
    -- a frozen member dropped out, or the address changed: only a request built for exactly the current state may replace the frozen one
    IF v_given IS DISTINCT FROM v_valid OR lower(btrim(COALESCE(p_payload ->> 'to', ''))) <> lower(btrim(v_email)) THEN
      RETURN jsonb_build_object('status', 'members_changed');
    END IF;
  ELSE
    IF v_valid IS NULL THEN
      UPDATE public.doc201_licence_notice_outbox SET state = 'suppressed', suppressed_reason = 'ineligible', updated_at = now() WHERE id = p_id;
      RETURN jsonb_build_object('status', 'suppressed', 'reason', 'ineligible');
    END IF;
    IF v_given IS DISTINCT FROM v_valid OR lower(btrim(COALESCE(p_payload ->> 'to', ''))) <> lower(btrim(v_email)) THEN
      RETURN jsonb_build_object('status', 'members_changed');
    END IF;
  END IF;

  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
     OR COALESCE(btrim(p_payload ->> 'to'), '') = '' OR COALESCE(btrim(p_payload ->> 'from'), '') = ''
     OR COALESCE(btrim(p_payload ->> 'subject'), '') = '' OR COALESCE(btrim(p_payload ->> 'html'), '') = '' THEN
    RAISE EXCEPTION 'doc201_licence_notice_verify_claim: p_payload needs to, from, subject and html' USING ERRCODE = '22023';
  END IF;
  v_ver := v_n.payload_version + 1;
  v_new := jsonb_build_object('to', p_payload ->> 'to', 'from', p_payload ->> 'from', 'subject', p_payload ->> 'subject',
                              'html', p_payload ->> 'html', 'member_ids', to_jsonb(v_valid));
  UPDATE public.doc201_licence_notice_outbox
     SET email_payload = v_new, payload_version = v_ver, claimed_at = now(), updated_at = now()
   WHERE id = p_id;
  RETURN jsonb_build_object('status', 'ok', 'payload', v_new, 'idempotency_key', 'doc201-licence-notice:' || p_id || ':v' || v_ver);
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_verify_claim(bigint, uuid, uuid[], jsonb, date) IS
  'Called right before sendEmail. Re-checks the members on the delivery day and FREEZES the provider request on the first call (version 1); a retry gets the same frozen request and idempotency key doc201-licence-notice:<id>:v<n>. Re-freezes (version + 1) only when a frozen member no longer qualifies or the recipient''s current address differs from the frozen one and the caller sends the exact current member set; an emptied address is suppressed no_email; no frozen member valid = suppressed ineligible. A true ok renews the lease. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_verify_claim(bigint, uuid, uuid[], jsonb, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_verify_claim(bigint, uuid, uuid[], jsonb, date) TO service_role;

-- 8. the runner's own decisions and the email result ------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_suppress(p_id bigint, p_token uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
AS $$
BEGIN
  IF p_id IS NULL OR p_token IS NULL OR p_reason IS NULL OR p_reason NOT IN ('registry_off', 'email_suppressed', 'no_email') THEN
    RETURN false;
  END IF;
  UPDATE public.doc201_licence_notice_outbox
     SET state = 'suppressed', suppressed_reason = p_reason, updated_at = now()
   WHERE id = p_id AND state = 'sending' AND claim_token = p_token;
  RETURN FOUND;
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_suppress(bigint, uuid, text) IS
  'The runner''s own decisions on a claimed row: registry_off, email_suppressed, no_email (all terminal). Needs state sending + the claim token; true when the row was suppressed. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_suppress(bigint, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_suppress(bigint, uuid, text) TO service_role;

-- The runner hit its time budget with claimed rows it never started: hand them back untouched. Each row must still be sending with the SAME
-- claim token (a reclaimed row's old worker is a no-op); it returns to pending and the attempt the claim added is given back, so a deadline
-- never burns one of the three attempts. A row whose email request is already frozen keeps the payload (verify_claim reuses it).
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_release(p_ids bigint[], p_tokens uuid[])
RETURNS int
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
AS $$
DECLARE
  v_n int;
BEGIN
  IF p_ids IS NULL OR p_tokens IS NULL OR cardinality(p_ids) = 0 OR cardinality(p_ids) <> cardinality(p_tokens) OR cardinality(p_ids) > 500 THEN
    RETURN 0;
  END IF;
  UPDATE public.doc201_licence_notice_outbox n
     SET state = 'pending', claim_token = NULL, claimed_at = NULL, attempts = GREATEST(n.attempts - 1, 0), updated_at = now()
    FROM unnest(p_ids, p_tokens) AS c(id, token)
   WHERE n.id = c.id AND n.state = 'sending' AND n.claim_token = c.token;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_release(bigint[], uuid[]) IS
  'Gives claimed but unstarted rows back after a time budget: each id needs state sending + its claim token; it returns to pending, the claim''s attempt is refunded, the lease is cleared. Returns how many were released. Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_release(bigint[], uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_release(bigint[], uuid[]) TO service_role;

-- 'sent': the email went out (needs a frozen request); delivered_at / delivered_day are stamped for the FROZEN member ids only (p_today only
-- stamps delivered_day for tests). 'retry': back to pending at the next day 08:00 PHT, or failed after the third attempt.
CREATE OR REPLACE FUNCTION public.doc201_licence_notice_email_result(
  p_id         bigint,
  p_token      uuid,
  p_outcome    text,
  p_error_code text DEFAULT NULL,
  p_today      date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
AS $$
DECLARE
  v_n     public.doc201_licence_notice_outbox%ROWTYPE;
  v_today date := COALESCE(p_today, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_code  text := CASE WHEN p_error_code ~ '^[a-z0-9_]{1,40}$' THEN p_error_code ELSE 'send_failed' END;
BEGIN
  IF p_id IS NULL OR p_token IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('sent', 'retry') THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  SELECT * INTO v_n FROM public.doc201_licence_notice_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  IF v_n.channel <> 'email' THEN RETURN jsonb_build_object('status', 'wrong_channel'); END IF;
  IF v_n.state <> 'sending' OR v_n.claim_token IS DISTINCT FROM p_token THEN RETURN jsonb_build_object('status', 'stale_claim'); END IF;

  IF p_outcome = 'sent' THEN
    IF v_n.email_payload IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'reason', 'not_verified'); END IF;
    UPDATE public.doc201_licence_notice_outbox SET state = 'sent', sent_at = now(), last_error_code = NULL, updated_at = now() WHERE id = p_id;
    UPDATE public.doc201_licence_notice_members m
       SET delivered_at = now(), delivered_day = v_today
     WHERE m.outbox_id = p_id AND m.dropped_reason IS NULL
       AND (v_n.email_payload -> 'member_ids') ? (m.employee_id)::text;
    RETURN jsonb_build_object('status', 'sent');
  ELSIF v_n.attempts >= 3 THEN
    UPDATE public.doc201_licence_notice_outbox SET state = 'failed', last_error_code = v_code, updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('status', 'failed');
  ELSE
    UPDATE public.doc201_licence_notice_outbox
       SET state = 'pending', claim_token = NULL, claimed_at = NULL, last_error_code = v_code, updated_at = now(),
           next_attempt_at = (((now() AT TIME ZONE 'Asia/Manila')::date + 1)::timestamp + time '08:00') AT TIME ZONE 'Asia/Manila'
     WHERE id = p_id;
    RETURN jsonb_build_object('status', 'retry');
  END IF;
END;
$$;

COMMENT ON FUNCTION public.doc201_licence_notice_email_result(bigint, uuid, text, text, date) IS
  'Records an email attempt (needs state sending + the claim token): sent (stamps delivered_at / delivered_day for the frozen member ids only), or retry = back to pending at the next day 08:00 PHT (failed after the third attempt). The error code must be a constant snake_case code (else send_failed). Service role only.';
REVOKE ALL ON FUNCTION public.doc201_licence_notice_email_result(bigint, uuid, text, text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_notice_email_result(bigint, uuid, text, text, date) TO service_role;

-- 9. registry ---------------------------------------------------------------------------------------------------------------------------
-- Kinds are mandatory (no opt-out); route_via_registry stays false: the recipients are decided in SQL above, the registry audience is
-- informational, the enabled switch and the channels still apply (the runner reads them with getNotificationMetaStrict). DATA ONLY; the
-- fixture lib/notifications/__fixtures__/registry-audience.json mirrors it.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'doc201.licence_expiring', 'Your security licence is about to expire',
   'Tells a guard that their security licence expires within 30 days (or today). Sent by the daily licence notice run and by Notify now.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], true, '[{"t":"subject_guard"}]'::jsonb, false, '2026-11-15'),
  ('personal', 'doc201.licence_expired', 'Your security licence has expired',
   'Tells a guard that their security licence has expired, weekly until it is renewed. Sent by the daily licence notice run and by Notify now.',
   'Deployment', 'high', true, true, ARRAY['in_app', 'email']::text[], true, '[{"t":"subject_guard"}]'::jsonb, false, '2026-11-15'),
  ('supervisor', 'doc201.licence_expiring', 'Guards'' security licences about to expire',
   'Tells the detachment''s supervisors which of their guards have a security licence expiring within 30 days.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], true, '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-11-15'),
  ('supervisor', 'doc201.licence_expired', 'Guards with an expired security licence',
   'Weekly line-up for the detachment''s supervisors of the guards whose security licence has expired, with a short note on the days a guard newly expires.',
   'Deployment', 'high', true, true, ARRAY['in_app', 'email']::text[], true, '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-11-15'),
  ('admin', 'doc201.licence_expiring_no_supervisor', 'Licences about to expire — guards with no supervisor',
   'Tells HR which guards with no reachable supervisor have a security licence expiring within 30 days.',
   'Deployment', 'medium', true, true, ARRAY['in_app', 'email']::text[], true,
   '[{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"},{"t":"owner"}]'::jsonb, false, '2026-11-15'),
  ('admin', 'doc201.licence_expired_no_supervisor', 'Expired licences — guards with no supervisor',
   'Weekly line-up for HR of the guards with an expired security licence and no reachable supervisor.',
   'Deployment', 'high', true, true, ARRAY['in_app', 'email']::text[], true,
   '[{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"},{"t":"owner"}]'::jsonb, false, '2026-11-15')
ON CONFLICT (source, key) DO NOTHING;

-- 10. doc201_licence_due_rows: last_notice_at ---------------------------------------------------------------------------------------------
-- The body of 20261130100000 with ONE change: last_notice_at = the newest delivery, to the guard's supervisors / HR (audience oversight)
-- by IN-APP row, of a notice about the CURRENT licence date. Same signature, OUT columns, SET clauses and grants.
CREATE OR REPLACE FUNCTION public.doc201_licence_due_rows(
  p_today           date,
  p_from            date,
  p_to              date,
  p_expired_only    boolean,
  p_include_pending boolean,
  p_scope           uuid[],
  p_all             boolean,
  p_search          text,
  p_sort            text,
  p_limit           integer,
  p_offset          integer
)
RETURNS TABLE (
  employee_id              uuid,
  full_name                text,
  guard_code               text,
  status                   text,
  detachment_id            uuid,
  detachment_name          text,
  supervisor_names         text[],
  licence_expiry_date      date,
  renewal_in_review        boolean,
  submission_marker_missing boolean,
  hard_copy_state          text,
  last_notice_at           timestamptz,
  total_count              bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH args AS (
    SELECT
      CASE WHEN split_part(COALESCE(p_sort, ''), ':', 1) IN ('expiry', 'name', 'detachment')
           THEN split_part(p_sort, ':', 1) ELSE 'expiry' END AS sort_key,
      (split_part(COALESCE(p_sort, ''), ':', 2) = 'desc') AS sort_desc,
      CASE WHEN btrim(COALESCE(p_search, '')) = '' THEN NULL
           ELSE '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%' END AS pattern
  ),
  base AS (
    SELECT e.id AS employee_id,
           e.full_name,
           e.guard_code,
           e.status,
           e.detachment_id,
           d.name AS detachment_name,
           e.license_expiry_date,
           EXISTS (
             SELECT 1 FROM public.employee_document_records pr
             JOIN public.document_types pdt ON pdt.id = pr.document_type_id
             WHERE pr.employee_id = e.id AND pdt.key = 'security_license' AND pr.pending_renewal_id IS NOT NULL
           ) AS renewal_in_review,
           (EXISTS (
             SELECT 1 FROM public.doc201_renewal_submissions s
             JOIN public.document_types sdt ON sdt.id = s.document_type_id
             WHERE s.employee_id = e.id AND sdt.key = 'security_license' AND s.status = 'pending'
           ) AND NOT EXISTS (
             SELECT 1 FROM public.employee_document_records pr
             JOIN public.document_types pdt ON pdt.id = pr.document_type_id
             WHERE pr.employee_id = e.id AND pdt.key = 'security_license' AND pr.pending_renewal_id IS NOT NULL
           )) AS submission_marker_missing
    FROM public.employees e
    LEFT JOIN public.detachments d ON d.id = e.detachment_id
    CROSS JOIN args a
    WHERE e.license_expiry_date IS NOT NULL
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (
        COALESCE(p_include_pending, false)
        OR NOT EXISTS (
          SELECT 1 FROM public.employee_document_records pr
          JOIN public.document_types pdt ON pdt.id = pr.document_type_id
          WHERE pr.employee_id = e.id
            AND pdt.key = 'security_license'
            AND pr.pending_renewal_id IS NOT NULL
        )
      )
      AND (NOT COALESCE(p_expired_only, false) OR e.license_expiry_date < p_today)
      AND (p_from IS NULL OR e.license_expiry_date >= p_from)
      AND (p_to IS NULL OR e.license_expiry_date <= p_to)
      AND (
        COALESCE(p_all, false)
        OR (p_scope IS NOT NULL AND e.detachment_id = ANY (p_scope))
      )
      AND (
        a.pattern IS NULL
        OR e.full_name ILIKE a.pattern
        OR e.guard_code ILIKE a.pattern
        OR d.name ILIKE a.pattern
      )
  ),
  ranked AS (
    SELECT b.*,
           count(*) OVER () AS total_count,
           row_number() OVER (
             ORDER BY
               CASE WHEN a.sort_key = 'expiry' AND NOT a.sort_desc THEN b.license_expiry_date END ASC,
               CASE WHEN a.sort_key = 'expiry' AND a.sort_desc THEN b.license_expiry_date END DESC,
               CASE WHEN a.sort_key = 'name' AND NOT a.sort_desc THEN lower(b.full_name) END ASC,
               CASE WHEN a.sort_key = 'name' AND a.sort_desc THEN lower(b.full_name) END DESC,
               CASE WHEN a.sort_key = 'detachment' AND NOT a.sort_desc THEN lower(b.detachment_name) END ASC NULLS LAST,
               CASE WHEN a.sort_key = 'detachment' AND a.sort_desc THEN lower(b.detachment_name) END DESC NULLS LAST,
               b.license_expiry_date ASC,
               lower(b.full_name) ASC,
               b.employee_id ASC
           ) AS rn
    FROM base b CROSS JOIN args a
  )
  SELECT r.employee_id,
         r.full_name,
         r.guard_code,
         r.status,
         r.detachment_id,
         r.detachment_name,
         COALESCE((
           SELECT array_agg(sup.full_name ORDER BY lower(sup.full_name), sup.id)
           FROM public.detachment_supervisors ds
           JOIN public.employees sup ON sup.id = ds.employee_id
           WHERE ds.detachment_id = r.detachment_id
             AND sup.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
         ), ARRAY[]::text[]) AS supervisor_names,
         r.license_expiry_date AS licence_expiry_date,
         r.renewal_in_review,
         r.submission_marker_missing,
         CASE WHEN hc.generation IS NULL OR NOT COALESCE(hc.found, false) THEN NULL
              WHEN hl.action = 'received' AND hl.for_generation = hc.generation THEN 'received'
              WHEN hl.action = 'received' THEN 'stale'
              ELSE 'missing' END AS hard_copy_state,
         (SELECT max(nm.delivered_at)
            FROM public.doc201_licence_notice_members nm
            JOIN public.doc201_licence_notice_outbox no_ ON no_.id = nm.outbox_id
           WHERE nm.employee_id = r.employee_id
             AND nm.audience = 'oversight'
             AND no_.channel = 'in_app'
             AND nm.licence_expiry_date = r.license_expiry_date) AS last_notice_at,
         r.total_count
  FROM ranked r
  LEFT JOIN LATERAL public.doc201_hard_copy_current(r.employee_id, 'lesc') hc ON true
  LEFT JOIN LATERAL public.doc201_hard_copy_latest(r.employee_id, 'lesc', NULL) hl ON true
  WHERE r.rn > GREATEST(COALESCE(p_offset, 0), 0)
    AND (p_limit IS NULL OR r.rn <= GREATEST(COALESCE(p_offset, 0), 0) + p_limit)
  ORDER BY r.rn
$$;

REVOKE ALL ON FUNCTION public.doc201_licence_due_rows(date, date, date, boolean, boolean, uuid[], boolean, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_due_rows(date, date, date, boolean, boolean, uuid[], boolean, text, text, integer, integer)
  TO service_role;

COMMENT ON FUNCTION public.doc201_licence_due_rows(date, date, date, boolean, boolean, uuid[], boolean, text, text, integer, integer) IS
  'The Overview calendar''s License population (the licence arm of doc201_due_by_month, copied verbatim) as a paged list. Count parity with the calendar is proven in supabase/tests/doc201_licence_due_rows.test.sql. SERVICE ROLE ONLY: the caller authorizes (p_all after the admin 201 Files gate, else a roster scope; NULL or empty scope with p_all false = no rows). last_notice_at = the newest delivery to the guard''s supervisors / HR (in-app) of a notice about the current licence date; NULL when never.';
