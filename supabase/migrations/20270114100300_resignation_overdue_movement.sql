-- Resignation records PR 3b, part 2 (#2607 ruling f; owner 2026-11-28/29): the nightly PENDING Resignation movement after a resignation letter's last
-- working day passes with no Resignation recorded, and the in-app notice to Discipline + Deployment staff.
--
-- RULING (f). After the last working day with no Resignation movement, a nightly run AUTO-FILES a `resigned` movement as PENDING (the system actor
-- files it); it NEVER acknowledges: employees.status and the headcount change only when a person acknowledges (Guard Movement). Not on the Out-Guards
-- tracker. Owner 11-29: Discipline Officer and someone from Deployment, not HR, hear about it and act; letters stay OFF until the activation file.
--
-- WHAT. (1) resignation_overdue_movement_log: one row per outcome of the run for a key (filing_id, overdue_cycle, last_day): 'filed' (movement_id)
-- or 'no_site' (the guard has no site to file at; one WARNING-anchor row per key). A snapshot: no FKs. (2) resignation_person_waiting(guard): the ONE
-- predicate for "a person's waiting Resignation" (a `resigned` movement in pending / needs_review, unapplied, NOT in the log). (3)
-- _resignation_overdue_key_blocked(...): dedupe (decision 3): a key is filed again only when every earlier 'filed' row for it was withdrawn or cancelled
-- BY THE SYSTEM; a row a person cancelled, an open row and an acknowledged row block it. (4) resignation_movement_notice_log + the registry kind
-- resignation_movement_filed (in-app, mandatory; recipients decided in SQL: resignation_movement_staff_users(), previous file). (5)
-- _resignation_overdue_movement_impl(date): the run, answering {filed, withdrawn, cancelled, skipped, failed, no_site, open_exit, notices_skipped,
-- notice_failed}. The PUBLIC wrapper resignation_overdue_movement_run(date) that unlocks the letter type's activation is NOT created here (the
-- activation file creates it); EXECUTE on the impl is revoked from every API role including service_role.
--
-- THE RUN (three passes, each guard in its own subtransaction: one bad row never blocks the others):
--   0. advisory run lock; the letter type missing or inactive => zeros (the recovery switch).
--   1. own unapplied rows (pending / needs_review, applied_to_status false): withdrawn (pending) or cancelled by the system (needs_review; withdrawn is
--      not a legal edge from needs_review) when the letter is gone / not live / another filing (reason A), the last day or cycle changed or is no longer
--      past (B), or a person's waiting Resignation exists (C, "a person's Resignation wins"). Never touches an applied row or a person's row.
--   2. file: every live letter with expiry_date < today and no blocked key: not when a person's / another open exit (pending or needs_review,
--      unapplied, of a terminal type) is waiting (counted open_exit, visible in the cron detail). Flagged rows never block (a flagged exit applied the
--      exit; a live letter means the guard is not terminal, so it is left over from an earlier employment). Site = the guard's current detachment, else
--      the letter's filing site if it still exists, else 'no_site' (one anchor row per key; it never blocks filing: every night the site is re-read).
--   3. notices: for each open 'filed' row (and each 'no_site' anchor whose key has no filed row and whose letter is still live) the missing notices go to
--      resignation_movement_staff_users() minus the guard's own accounts, each recipient in its own subtransaction AFTER the filing committed its own;
--      a notice failure never undoes a filing. A notice-log row is written in the same statement as the inbox row, so no recipient hears twice. The
--      registry row off => nothing sent, counted notices_skipped.
--
-- LOCK ORDER (PR 1 header: employee row -> letter row -> per-employee advisory -> tag / epoch rows). The run takes the run advisory lock, then per guard
-- the employee row FOR SHARE SKIP LOCKED, then the movement row FOR UPDATE SKIP LOCKED (pass 1) or the letter row FOR SHARE SKIP LOCKED, and holds them
-- to the end of the run: a status change or letter edit that starts later waits for the run, one already in progress is skipped to the next night. It
-- NEVER takes the per-employee resignation advisory lock and never waits on a row lock, so no transaction can wait on the run while the run waits on it.
-- Proof: scripts/sql-arms/20270114100300-resignation-overdue-movement-race.mjs.
--
-- WHY PENDING and the named residuals: a person filing a Resignation in the same second can leave two waiting rows; the next run withdraws its own
-- (reason C); the acknowledge-time provenance check (the row-guard file) stops a stale acknowledge meanwhile. A pending exit left over from an earlier
-- employment blocks filing until staff resolve it in the queue (named in the cron detail each night as open_exit).
--
-- BACKOUT: switch the letter type off (the run then does nothing). Log rows, movements and notices are kept.
-- replay-ok: no production-keyed assertion; the registry row is plain data.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 1. The run log (a snapshot of what the run did; nobody reads it but the DEFINER functions below)
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.resignation_overdue_movement_log (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  filing_id          uuid        NOT NULL,
  overdue_cycle      int         NOT NULL,
  last_day           date        NOT NULL,
  document_record_id uuid        NOT NULL,
  employee_id        uuid        NOT NULL,
  outcome            text        NOT NULL CHECK (outcome IN ('filed', 'no_site')),
  movement_id        uuid        UNIQUE,
  logged_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome = 'filed') = (movement_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS resignation_overdue_movement_log_key_idx
  ON public.resignation_overdue_movement_log (filing_id, overdue_cycle, last_day);
CREATE UNIQUE INDEX IF NOT EXISTS resignation_overdue_movement_log_no_site_uq
  ON public.resignation_overdue_movement_log (filing_id, overdue_cycle, last_day) WHERE outcome = 'no_site';
ALTER TABLE public.resignation_overdue_movement_log ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: resignation_overdue_movement_log — unreachable by design: no client reads it; only the DEFINER resignation functions read and write it
REVOKE ALL ON public.resignation_overdue_movement_log FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.resignation_overdue_movement_log IS
  'Outcomes of the nightly Resignation filing run (#2607 ruling f): one row per filed movement or per no-site anchor, keyed by (filing, overdue cycle, last day). No policies, no grants.';

CREATE TABLE IF NOT EXISTS public.resignation_movement_notice_log (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  log_id            bigint      NOT NULL,
  state             text        NOT NULL CHECK (state IN ('filed', 'no_site')),
  recipient_user_id uuid        NOT NULL,
  notification_id   uuid        NOT NULL,
  sent_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (log_id, state, recipient_user_id)
);
ALTER TABLE public.resignation_movement_notice_log ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: resignation_movement_notice_log — unreachable by design: no client reads it; only the DEFINER run reads and writes it
REVOKE ALL ON public.resignation_movement_notice_log FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.resignation_movement_notice_log IS
  'Delivered "a Resignation was filed automatically" notices (#2607): one row per log row, state and recipient, written in the same statement as the inbox row. No policies, no grants.';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 2. The predicates (created right after the log they read; internal: service_role may call the first, nobody the second)
-- ---------------------------------------------------------------------------------------------------------------------------------------
-- A person's waiting Resignation: a `resigned` movement in pending / needs_review, unapplied, that the run did NOT file. An acknowledged or flagged
-- row is never "waiting" (an exit from an earlier employment must not withdraw the new row every night).
CREATE OR REPLACE FUNCTION public.resignation_person_waiting(p_guard uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.guard_movement_reports g
     WHERE g.guard_id = p_guard AND g.movement_type = 'resigned'
       AND g.review_status IN ('pending', 'needs_review') AND g.applied_to_status IS NOT TRUE
       AND NOT EXISTS (SELECT 1 FROM public.resignation_overdue_movement_log l WHERE l.movement_id = g.id)
  );
$$;

-- Dedupe: a key is blocked unless every earlier 'filed' row for it ended by the SYSTEM (withdrawn / cancelled by the system actor).
CREATE OR REPLACE FUNCTION public._resignation_overdue_key_blocked(p_filing uuid, p_cycle int, p_last_day date)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.resignation_overdue_movement_log l
      JOIN public.guard_movement_reports g ON g.id = l.movement_id
     WHERE l.outcome = 'filed' AND l.filing_id = p_filing AND l.overdue_cycle = p_cycle AND l.last_day = p_last_day
       AND NOT ((g.review_status = 'withdrawn' AND g.withdrawn_by IS NOT DISTINCT FROM '00000000-0000-0000-0000-0000000005a5'::uuid)
             OR (g.review_status = 'cancelled' AND g.cancelled_by IS NOT DISTINCT FROM '00000000-0000-0000-0000-0000000005a5'::uuid))   -- NULL-safe: a cancel with no actor is a person's, it blocks (R1-B3)
  );
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 3. The run
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._resignation_overdue_movement_impl(p_today date)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_sys    constant uuid := '00000000-0000-0000-0000-0000000005a5';
  v_letter uuid := public.resignation_letter_type_id();
  v_filed int := 0; v_withdrawn int := 0; v_cancelled int := 0; v_skipped int := 0; v_failed int := 0;
  v_no_site int := 0; v_open_exit int := 0; v_notices_skipped int := 0; v_notice_failed int := 0;
  v_on     boolean;
  l        record;
  r        record;
  rcp      record;
  v_mv     record;
  v_rec    public.employee_document_records%ROWTYPE;
  v_emp_status text;
  v_emp_det uuid;
  v_emp_name text;
  v_site   uuid;
  v_reason text;
  v_new_id uuid;
  v_state  text;
  v_det    uuid;
  v_nid    uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(pg_catalog.hashtext('ew_resign_overdue_movement_run'));
  -- the recovery switch: a letter type that is off does nothing (the row guard keeps protecting rows already filed)
  IF v_letter IS NULL OR NOT COALESCE((SELECT dt.is_active FROM public.document_types dt WHERE dt.id = v_letter), false) THEN
    RETURN jsonb_build_object('filed', 0, 'withdrawn', 0, 'cancelled', 0, 'skipped', 0, 'failed', 0, 'no_site', 0, 'open_exit', 0,
                              'notices_skipped', 0, 'notice_failed', 0);
  END IF;

  -- PASS 1: the run's own unapplied rows that no longer match the letter
  FOR l IN
    SELECT lg.id AS log_id, lg.filing_id, lg.overdue_cycle, lg.last_day, lg.document_record_id, lg.employee_id, lg.movement_id
      FROM public.resignation_overdue_movement_log lg
      JOIN public.guard_movement_reports g ON g.id = lg.movement_id
     WHERE lg.outcome = 'filed' AND g.review_status IN ('pending', 'needs_review') AND g.applied_to_status IS NOT TRUE
     ORDER BY lg.id
  LOOP
    BEGIN
      PERFORM 1 FROM public.employees e WHERE e.id = l.employee_id FOR SHARE SKIP LOCKED;
      IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
      SELECT g.id, g.review_status INTO v_mv
        FROM public.guard_movement_reports g
       WHERE g.id = l.movement_id AND g.review_status IN ('pending', 'needs_review') AND g.applied_to_status IS NOT TRUE
         AND g.guard_id = l.employee_id AND g.movement_type = 'resigned' AND g.submitted_by = c_sys
         FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;   -- locked by a person's edit, or already moved on: the next night looks again

      SELECT * INTO v_rec FROM public.employee_document_records rec WHERE rec.id = l.document_record_id FOR SHARE SKIP LOCKED;
      v_reason := NULL;
      IF NOT FOUND THEN
        IF EXISTS (SELECT 1 FROM public.employee_document_records rec WHERE rec.id = l.document_record_id) THEN
          v_skipped := v_skipped + 1; CONTINUE;   -- the letter is held by a correction in progress
        END IF;
        v_reason := 'the resignation letter was removed, or the guard''s exit was recorded another way.';
      ELSIF NOT public.resignation_filing_live(v_rec) OR v_rec.filing_id IS DISTINCT FROM l.filing_id THEN
        v_reason := 'the resignation letter was removed, or the guard''s exit was recorded another way.';
      ELSIF v_rec.overdue_cycle IS DISTINCT FROM l.overdue_cycle OR v_rec.expiry_date IS DISTINCT FROM l.last_day
            OR v_rec.expiry_date IS NULL OR v_rec.expiry_date >= p_today THEN
        v_reason := 'the last working day on the resignation letter was changed.';
      ELSIF public.resignation_person_waiting(l.employee_id) THEN
        v_reason := 'a Resignation filed by a person is on record.';
      END IF;
      IF v_reason IS NULL THEN CONTINUE; END IF;   -- still matches: keep waiting for staff

      IF v_mv.review_status = 'pending' THEN
        UPDATE public.guard_movement_reports
           SET review_status = 'withdrawn', withdrawn_at = now(), withdrawn_by = c_sys, withdrawn_reason = 'Withdrawn automatically: ' || v_reason, updated_at = now()
         WHERE id = l.movement_id;
        INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
        VALUES (l.movement_id, 'pending', 'withdrawn', c_sys, 'system', 'Withdrawn automatically: ' || v_reason);
        v_withdrawn := v_withdrawn + 1;
      ELSE
        UPDATE public.guard_movement_reports
           SET review_status = 'cancelled', cancelled_at = now(), cancelled_by = c_sys, cancel_reason = 'Cancelled automatically: ' || v_reason, updated_at = now()
         WHERE id = l.movement_id;
        INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
        VALUES (l.movement_id, 'needs_review', 'cancelled', c_sys, 'system', 'Cancelled automatically: ' || v_reason);
        v_cancelled := v_cancelled + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
      RAISE WARNING 'resignation_overdue_movement: a guard failed (SQLSTATE %)', SQLSTATE;   -- constant text + the code only (no names, no ids)
    END;
  END LOOP;

  -- PASS 2: file the pending Resignation for every live letter whose last day has passed
  FOR r IN
    SELECT rec.id AS rec_id, rec.employee_id, rec.filing_id, rec.overdue_cycle, rec.expiry_date
      FROM public.employee_document_records rec
     WHERE rec.document_type_id = v_letter AND public.resignation_filing_live(rec) AND rec.expiry_date IS NOT NULL AND rec.expiry_date < p_today
     ORDER BY rec.id
  LOOP
    IF public._resignation_overdue_key_blocked(r.filing_id, r.overdue_cycle, r.expiry_date) THEN CONTINUE; END IF;   -- already filed / handled: not counted
    BEGIN
      SELECT e.status, e.detachment_id, NULLIF(btrim(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), '')
        INTO v_emp_status, v_emp_det, v_emp_name
        FROM public.employees e WHERE e.id = r.employee_id FOR SHARE SKIP LOCKED;
      IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
      SELECT * INTO v_rec FROM public.employee_document_records rec WHERE rec.id = r.rec_id FOR SHARE SKIP LOCKED;
      IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
      -- the letter as it is NOW, under the lock: a correction or an exit committed since the outer read changes one of these
      IF NOT (public.resignation_filing_live(v_rec) AND v_rec.filing_id IS NOT DISTINCT FROM r.filing_id
              AND v_rec.overdue_cycle IS NOT DISTINCT FROM r.overdue_cycle AND v_rec.expiry_date IS NOT DISTINCT FROM r.expiry_date
              AND v_rec.expiry_date < p_today) THEN
        v_skipped := v_skipped + 1; CONTINUE;
      END IF;
      IF public._resignation_overdue_key_blocked(r.filing_id, r.overdue_cycle, r.expiry_date) THEN v_skipped := v_skipped + 1; CONTINUE; END IF;

      IF EXISTS (SELECT 1 FROM public.guard_movement_reports g
                  WHERE g.guard_id = r.employee_id AND public.resignation_status_is_terminal(g.movement_type)
                    AND g.review_status IN ('pending', 'needs_review') AND g.applied_to_status IS NOT TRUE) THEN
        v_open_exit := v_open_exit + 1; CONTINUE;
      END IF;

      v_site := v_emp_det;
      IF v_site IS NULL THEN
        SELECT d.id INTO v_site FROM public.detachments d WHERE d.id = v_rec.filing_site_id;
      END IF;
      IF v_site IS NULL THEN
        v_no_site := v_no_site + 1;
        INSERT INTO public.resignation_overdue_movement_log (filing_id, overdue_cycle, last_day, document_record_id, employee_id, outcome)
        VALUES (r.filing_id, r.overdue_cycle, r.expiry_date, r.rec_id, r.employee_id, 'no_site')
        ON CONFLICT (filing_id, overdue_cycle, last_day) WHERE outcome = 'no_site' DO NOTHING;   -- the anchor of the one notice; never blocks filing
        CONTINUE;
      END IF;

      INSERT INTO public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, submitted_by, notes)
      VALUES (r.employee_id, v_site, 'resigned', r.expiry_date, c_sys,
              'Auto-filed: last working day passed (' || to_char(r.expiry_date, 'DD Mon YYYY') || ') with no Resignation movement. '
              || 'From the resignation letter; Discipline or Deployment to acknowledge.')
      RETURNING id INTO v_new_id;
      INSERT INTO public.resignation_overdue_movement_log (filing_id, overdue_cycle, last_day, document_record_id, employee_id, outcome, movement_id)
      VALUES (r.filing_id, r.overdue_cycle, r.expiry_date, r.rec_id, r.employee_id, 'filed', v_new_id);
      v_filed := v_filed + 1;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
      RAISE WARNING 'resignation_overdue_movement: a guard failed (SQLSTATE %)', SQLSTATE;
    END;
  END LOOP;

  -- PASS 3: the notices (the filings above committed their own subtransactions; a failed recipient never undoes one)
  v_on := EXISTS (SELECT 1 FROM public.notification_registry n WHERE n.source = 'personal' AND n.key = 'resignation_movement_filed' AND n.enabled);
  FOR l IN
    SELECT lg.id AS log_id, lg.employee_id, lg.last_day, lg.outcome, lg.movement_id, g.id AS mv_id, g.detachment_id AS mv_det
      FROM public.resignation_overdue_movement_log lg
      LEFT JOIN public.guard_movement_reports g ON g.id = lg.movement_id
     WHERE (lg.outcome = 'filed' AND g.review_status IN ('pending', 'needs_review'))
        OR (lg.outcome = 'no_site'
            AND NOT EXISTS (SELECT 1 FROM public.resignation_overdue_movement_log f
                             WHERE f.outcome = 'filed' AND f.filing_id = lg.filing_id AND f.overdue_cycle = lg.overdue_cycle AND f.last_day = lg.last_day)
            AND EXISTS (SELECT 1 FROM public.employee_document_records rec
                         WHERE rec.id = lg.document_record_id AND public.resignation_filing_live(rec) AND rec.filing_id = lg.filing_id
                           AND rec.overdue_cycle = lg.overdue_cycle AND rec.expiry_date = lg.last_day)
            -- still true now (R1-B7): no site since, and no exit waiting that makes the filing pass skip the guard
            AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = lg.employee_id AND e.detachment_id IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM public.employee_document_records rec
                              JOIN public.detachments d ON d.id = rec.filing_site_id WHERE rec.id = lg.document_record_id)
            AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports w
                             WHERE w.guard_id = lg.employee_id AND public.resignation_status_is_terminal(w.movement_type)
                               AND w.review_status IN ('pending', 'needs_review') AND w.applied_to_status IS NOT TRUE))
     ORDER BY lg.id
  LOOP
    v_state := CASE WHEN l.outcome = 'filed' THEN 'filed' ELSE 'no_site' END;
    v_det := CASE WHEN l.outcome = 'filed' THEN l.mv_det ELSE (SELECT e.detachment_id FROM public.employees e WHERE e.id = l.employee_id) END;
    SELECT NULLIF(btrim(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), '') INTO v_emp_name FROM public.employees e WHERE e.id = l.employee_id;
    FOR rcp IN
      SELECT s.user_id FROM public.resignation_movement_staff_users() s
       WHERE s.user_id <> ALL (public.doc201_licence_accounts(l.employee_id))
         AND NOT EXISTS (SELECT 1 FROM public.resignation_movement_notice_log n
                          WHERE n.log_id = l.log_id AND n.state = v_state AND n.recipient_user_id = s.user_id)
       ORDER BY s.user_id
    LOOP
      IF NOT v_on THEN v_notices_skipped := v_notices_skipped + 1; CONTINUE; END IF;
      BEGIN   -- one recipient's error never blocks the others
        v_nid := gen_random_uuid();
        WITH n AS (
          INSERT INTO public.resignation_movement_notice_log (log_id, state, recipient_user_id, notification_id)
          VALUES (l.log_id, v_state, rcp.user_id, v_nid)
          ON CONFLICT DO NOTHING
          RETURNING notification_id
        )
        INSERT INTO public.notifications (id, recipient_id, kind, payload, related_guard_id, related_detachment_id)
        SELECT n.notification_id, rcp.user_id, 'resignation_movement_filed',
               jsonb_strip_nulls(jsonb_build_object('movement_id', l.movement_id, 'employee_id', l.employee_id, 'employee_name', v_emp_name,
                                                    'last_day', l.last_day, 'state', v_state)),
               l.employee_id, v_det
          FROM n;
      EXCEPTION WHEN OTHERS THEN
        v_notice_failed := v_notice_failed + 1;
        RAISE WARNING 'resignation_overdue_movement: a notice recipient failed (SQLSTATE %)', SQLSTATE;
      END;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('filed', v_filed, 'withdrawn', v_withdrawn, 'cancelled', v_cancelled, 'skipped', v_skipped, 'failed', v_failed,
                            'no_site', v_no_site, 'open_exit', v_open_exit, 'notices_skipped', v_notices_skipped, 'notice_failed', v_notice_failed);
END
$$;

COMMENT ON FUNCTION public._resignation_overdue_movement_impl(date) IS
  'Nightly Resignation filing (#2607 ruling f): files a PENDING Resignation after a live letter''s last day passed, withdraws / cancels its own stale rows, notifies Discipline + Deployment. Internal: only the activation wrapper (same owner) calls it.';
COMMENT ON FUNCTION public.resignation_person_waiting(uuid) IS
  'A person''s waiting Resignation (#2607): a resigned movement in pending / needs_review, unapplied, not filed by the nightly run. Service role only.';
COMMENT ON FUNCTION public._resignation_overdue_key_blocked(uuid, int, date) IS
  'Dedupe of the nightly Resignation filing (#2607): a (filing, cycle, last day) key is blocked unless every earlier filed row ended by the system. Internal.';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 4. The registry row (in-app only, mandatory; the recipients are decided in SQL, the audience here is informational)
-- ---------------------------------------------------------------------------------------------------------------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'resignation_movement_filed', 'A Resignation was filed automatically',
   'Tells Discipline and Deployment staff that a guard''s last working day passed with no Resignation recorded, so a pending Resignation was filed on Guard Movement for them to acknowledge (or that none could be filed for want of a site).',
   'Deployment', 'high', true, true, ARRAY['in_app']::text[], true,
   '[{"t":"class_admin","c":"discipline"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"discipline"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   false, '2026-11-29')
ON CONFLICT (source, key) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 5. ACLs
-- ---------------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.resignation_person_waiting(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_person_waiting(uuid) TO service_role;
REVOKE ALL ON FUNCTION public._resignation_overdue_key_blocked(uuid, int, date) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._resignation_overdue_movement_impl(date) FROM PUBLIC, anon, authenticated, service_role;

DO $post$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['public.resignation_person_waiting(uuid)', 'public._resignation_overdue_key_blocked(uuid, int, date)', 'public._resignation_overdue_movement_impl(date)'] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'resignation overdue movement: % must not be EXECUTE for an API role', f;
    END IF;
    IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = f::regprocedure) THEN
      RAISE EXCEPTION 'resignation overdue movement: % must be SECURITY DEFINER with a pinned search_path', f;
    END IF;
  END LOOP;
  IF has_function_privilege('service_role', 'public._resignation_overdue_movement_impl(date)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public._resignation_overdue_key_blocked(uuid, int, date)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.resignation_person_waiting(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'resignation overdue movement: the impl and the dedupe are internal; the person-waiting predicate is service_role only';
  END IF;
  IF NOT (SELECT bool_and(c.relrowsecurity) FROM pg_class c
           WHERE c.oid IN ('public.resignation_overdue_movement_log'::regclass, 'public.resignation_movement_notice_log'::regclass))
     OR has_table_privilege('anon', 'public.resignation_overdue_movement_log', 'SELECT') OR has_table_privilege('authenticated', 'public.resignation_overdue_movement_log', 'SELECT')
     OR has_table_privilege('service_role', 'public.resignation_overdue_movement_log', 'SELECT')
     OR has_table_privilege('anon', 'public.resignation_movement_notice_log', 'SELECT') OR has_table_privilege('authenticated', 'public.resignation_movement_notice_log', 'SELECT')
     OR has_table_privilege('service_role', 'public.resignation_movement_notice_log', 'SELECT') THEN
    RAISE EXCEPTION 'resignation overdue movement: both logs need RLS on and no grants';
  END IF;
  IF (SELECT count(*) FROM public.notification_registry WHERE source = 'personal' AND key = 'resignation_movement_filed'
        AND channels = ARRAY['in_app']::text[] AND mandatory AND enabled) <> 1 THEN
    RAISE EXCEPTION 'resignation overdue movement: the registry row (in_app only, mandatory, enabled)';
  END IF;
  IF EXISTS (SELECT 1 FROM public.document_types WHERE key = 'resignation_letter' AND is_active) THEN
    RAISE EXCEPTION 'resignation overdue movement: the letter type must stay INACTIVE in this migration';
  END IF;
END
$post$;
