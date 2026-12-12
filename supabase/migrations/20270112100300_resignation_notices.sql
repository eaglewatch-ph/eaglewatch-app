-- Resignation records PR 2, part 2 (#2607): the in-app reminders for a live resignation letter, and the activation gate for BOTH sweeps.
--
-- WHAT. (1) resignation_hr_users(): the HR audience (HR admin classification with an admin-tier role, or HR manager classification; NO super admin).
-- (2) resignation_notice_log: one row per DELIVERED notice (written in the same statement as the inbox row; no unsent state). (3)
-- resignation_notice_run(date): the nightly run the cron calls. For every LIVE letter filing it sends, per recipient, the most urgent crossed tier of
-- the fixed {30,14,7} cadence, or the overdue alert (-1) once per (filing, overdue_cycle) once the last day has passed. Recipients are resolved at
-- delivery time: the site's permanent SAs (doc201_licence_supervisor_users) + HR, minus the resigning guard's own accounts. (4) the two registry
-- kinds (in-app only, mandatory). (5) the catalog guard is REPLACED: switching the letter type on is refused until BOTH resignation_notice_run(date)
-- AND resignation_overdue_movement_run(date) (the auto-filed Resignation movement, a later PR) exist. The type stays INACTIVE here.
--
-- LOCK ORDER. resignation_notice_run takes pg_advisory_xact_lock(hashtext('ew_resign_notice_run')) first (overlapping cron runs serialise), reads
-- filings without locking them, then takes SELECT ... FOR SHARE SKIP LOCKED on each resigning guard's employees row (to read the site) and holds it to
-- the end of the run: a transfer or exit that starts later waits for the run, so the notice is serially "before the transfer"; a row already locked by a
-- transfer or exit in progress is skipped for this run (counted in skipped, nothing sent; the next nightly run sends it); one that committed before the
-- lock is caught by re-reading the filing's liveness right after the lock (resignation_filing_live), counted in skipped too. It never takes the per-employee resignation
-- advisory lock and writes only the log and the inbox. No cycle with the exit path (employee row -> per-employee advisory): the run never waits for
-- a row lock (SKIP LOCKED) and never takes that advisory lock, so no transaction can wait on the run while the run waits on it.
--
-- BACKOUT: deactivate the letter type (the run then sends nothing) or disable a registry row; log rows, notices and letters are kept.
-- replay-ok: no production-keyed assertion; the registry rows are plain data.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 1. The HR audience (service role only)
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resignation_hr_users()
RETURNS TABLE (user_id uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT pf.id
    FROM public.profiles pf
   WHERE pf.status = 'active'
     AND ('hr' = ANY (pf.admin_classifications) OR 'hr' = ANY (pf.manager_classifications))
     AND public.has_admin_tier_role(pf.roles);   -- both branches: a classification outlives a demotion, the admin-tier role is what makes it HR
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 2. The delivery log (a row exists only for a delivered notice)
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.resignation_notice_log (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  filing_id          uuid        NOT NULL,
  document_record_id uuid        NOT NULL,
  employee_id        uuid        NOT NULL,
  generation         uuid,
  overdue_cycle      int         NOT NULL DEFAULT 0,
  tier               smallint    NOT NULL CHECK (tier IN (30, 14, 7, -1)),
  last_day           date        NOT NULL,
  recipient_user_id  uuid        NOT NULL,
  recipient_role     text        NOT NULL CHECK (recipient_role IN ('sa', 'hr')),
  notification_id    uuid        NOT NULL,
  sent_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS resignation_notice_log_tier_uq
  ON public.resignation_notice_log (filing_id, generation, tier, recipient_user_id) WHERE tier > 0;
CREATE UNIQUE INDEX IF NOT EXISTS resignation_notice_log_overdue_uq
  ON public.resignation_notice_log (filing_id, overdue_cycle, recipient_user_id) WHERE tier = -1;
ALTER TABLE public.resignation_notice_log ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: resignation_notice_log — unreachable by design: no client reads it; only the DEFINER resignation_notice_run reads and writes it
REVOKE ALL ON public.resignation_notice_log FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.resignation_notice_log IS
  'Delivered resignation notices (#2607): one row per recipient and tier, written in the same statement as the inbox row. No policies, no grants: only resignation_notice_run reads and writes it.';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 3. The nightly run
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resignation_notice_run(p_today date)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_letter  uuid := public.resignation_letter_type_id();
  v_sent int := 0; v_skipped int := 0; v_failed int := 0; v_no_hr int := 0; v_disabled int := 0;
  v_on_sa   boolean; v_on_hr boolean;
  r         record;
  rcp       record;
  d         int;
  v_tier    smallint;
  v_has_sa  boolean;
  v_det     uuid;
  v_has_hr  boolean;
  v_paper   text;
  v_paper_by text;
  v_poss    text;
  v_pkind   text;
  v_pby     text;
  v_site    text;
  v_name    text;
  v_nid     uuid;
  v_done    boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(pg_catalog.hashtext('ew_resign_notice_run'));
  -- the recovery switch: a letter type that is off sends nothing
  IF v_letter IS NULL OR NOT COALESCE((SELECT dt.is_active FROM public.document_types dt WHERE dt.id = v_letter), false) THEN
    RETURN jsonb_build_object('sent', 0, 'skipped', 0, 'failed', 0, 'no_hr', 0, 'disabled', 0);
  END IF;
  -- a kind whose registry row is missing or off is skipped and counted (the TS dispatch applies `enabled`; this SQL run must too)
  v_on_sa := EXISTS (SELECT 1 FROM public.notification_registry n WHERE n.source = 'personal' AND n.key = 'resignation_last_day_sa' AND n.enabled);
  v_on_hr := EXISTS (SELECT 1 FROM public.notification_registry n WHERE n.source = 'personal' AND n.key = 'resignation_last_day_hr' AND n.enabled);

  FOR r IN
    SELECT rec.id AS rec_id, rec.employee_id, rec.filing_id, rec.generation, rec.expiry_date, rec.overdue_cycle, e.detachment_id,
           NULLIF(btrim(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')), '') AS emp_name
      FROM public.employee_document_records rec
      JOIN public.employees e ON e.id = rec.employee_id
     WHERE rec.document_type_id = v_letter AND public.resignation_filing_live(rec) AND rec.expiry_date IS NOT NULL
     ORDER BY rec.id
  LOOP
    d := r.expiry_date - p_today;
    v_tier := CASE WHEN d < 0 THEN -1 WHEN d <= 7 THEN 7 WHEN d <= 14 THEN 14 WHEN d <= 30 THEN 30 ELSE NULL END;
    IF v_tier IS NULL THEN v_skipped := v_skipped + 1; CONTINUE; END IF;

    -- the paper line: the original received FOR THIS generation = with HR; else the hard-copy projection (doc201_copy_rows) says whether a supervisor
    -- collected it ('collected', by whom) or the guard promised to bring it ('to_bring'); else not with HR
    SELECT CASE WHEN l.action = 'received' AND l.for_generation IS NOT DISTINCT FROM r.generation THEN 'with_hr' END INTO v_paper
      FROM public.doc201_hard_copy_latest(r.employee_id, 'resignation_letter') l LIMIT 1;
    v_paper_by := NULL;
    IF v_paper IS NULL THEN
      v_poss := NULL; v_pkind := NULL; v_pby := NULL;
      SELECT cr.possession, cr.promise_kind, cr.collected_by_name INTO v_poss, v_pkind, v_pby
        FROM public.doc201_copy_rows(p_today, NULL, ARRAY[r.employee_id]) cr
       WHERE cr.doc_key = 'resignation_letter' AND cr.lane = 'current'
       ORDER BY (cr.possession = 'with_supervisor') DESC, (cr.promise_id IS NOT NULL) DESC LIMIT 1;
      IF v_poss = 'with_supervisor' THEN v_paper := 'collected'; v_paper_by := NULLIF(btrim(v_pby), '');
      ELSIF v_pkind = 'will_submit' THEN v_paper := 'to_bring';
      END IF;
    END IF;
    v_paper := COALESCE(v_paper, 'not_with_hr');
    -- the guard's site AS OF NOW (a transfer after the outer read must not route the notice to the old site's supervisors): ONE read; the site name,
    -- the inbox link and both recipient queries all use it (a transfer between separate reads would mix two sites in one notice). FOR SHARE holds the
    -- row to the end of the run, so a transfer or exit that starts after this line commits only after this notice; SKIP LOCKED = a transfer or exit
    -- already holding the row (in progress, uncommitted): skip, the next run sends it. An exit that COMMITTED after the outer read but before this lock
    -- is not visible to SKIP LOCKED (the row is free): the filing's liveness is re-read below, under the lock.
    SELECT e2.detachment_id INTO v_det FROM public.employees e2 WHERE e2.id = r.employee_id FOR SHARE SKIP LOCKED;
    IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.employee_document_records rec2
                    WHERE rec2.id = r.rec_id AND public.resignation_filing_live(rec2)
                      AND rec2.filing_id IS NOT DISTINCT FROM r.filing_id AND rec2.generation IS NOT DISTINCT FROM r.generation
                      AND rec2.expiry_date IS NOT DISTINCT FROM r.expiry_date AND rec2.overdue_cycle IS NOT DISTINCT FROM r.overdue_cycle) THEN
      -- covered: the exit, and any change to the letter's filing, generation, last day or overdue cycle, committed between the outer read and the lock
      -- (a last-day correction keeps the record and stays live): nothing is sent for the stale values; the next run sends the right notice
      v_skipped := v_skipped + 1; CONTINUE;
    END IF;
    SELECT dd.name INTO v_site FROM public.detachments dd WHERE dd.id = v_det;
    v_name := COALESCE(r.emp_name, 'A guard');
    v_has_sa := EXISTS (SELECT 1 FROM public.doc201_licence_supervisor_users(v_det) s
                         WHERE s.user_id <> ALL (public.doc201_licence_accounts(r.employee_id)));
    v_has_hr := EXISTS (SELECT 1 FROM public.resignation_hr_users() h WHERE h.user_id <> ALL (public.doc201_licence_accounts(r.employee_id)));
    IF NOT v_has_hr THEN v_no_hr := v_no_hr + 1; END IF;

    FOR rcp IN
      SELECT s.user_id, 'sa'::text AS role FROM public.doc201_licence_supervisor_users(v_det) s
       WHERE s.user_id <> ALL (public.doc201_licence_accounts(r.employee_id))
      UNION
      SELECT h.user_id, 'hr'::text FROM public.resignation_hr_users() h
       WHERE h.user_id <> ALL (public.doc201_licence_accounts(r.employee_id))
    LOOP
      BEGIN   -- one recipient's error never blocks the others
        IF v_tier > 0 THEN
          v_done := EXISTS (SELECT 1 FROM public.resignation_notice_log g
                             WHERE g.filing_id = r.filing_id AND g.generation IS NOT DISTINCT FROM r.generation AND g.recipient_user_id = rcp.user_id
                               AND g.tier > 0 AND g.tier <= v_tier);
        ELSE
          v_done := EXISTS (SELECT 1 FROM public.resignation_notice_log g
                             WHERE g.filing_id = r.filing_id AND g.overdue_cycle = r.overdue_cycle AND g.recipient_user_id = rcp.user_id AND g.tier = -1);
        END IF;
        IF v_done THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
        -- a notice that WOULD go out, for a kind whose registry row is off: skipped and counted
        IF (rcp.role = 'sa' AND NOT v_on_sa) OR (rcp.role = 'hr' AND NOT v_on_hr) THEN v_disabled := v_disabled + 1; CONTINUE; END IF;
        v_nid := gen_random_uuid();
        WITH l AS (
          INSERT INTO public.resignation_notice_log
            (filing_id, document_record_id, employee_id, generation, overdue_cycle, tier, last_day, recipient_user_id, recipient_role, notification_id)
          VALUES (r.filing_id, r.rec_id, r.employee_id, r.generation, r.overdue_cycle, v_tier, r.expiry_date, rcp.user_id, rcp.role, v_nid)
          ON CONFLICT DO NOTHING
          RETURNING notification_id
        )
        INSERT INTO public.notifications (id, recipient_id, kind, payload, related_guard_id, related_detachment_id)
        SELECT l.notification_id, rcp.user_id, CASE WHEN rcp.role = 'sa' THEN 'resignation_last_day_sa' ELSE 'resignation_last_day_hr' END,
               jsonb_strip_nulls(jsonb_build_object(
                 'employee_id', r.employee_id, 'employee_name', v_name, 'last_day', r.expiry_date, 'days_left', d, 'tier', v_tier,
                 'paper', v_paper, 'paper_by', v_paper_by, 'site', v_site, 'no_sa', CASE WHEN NOT v_has_sa AND rcp.role = 'hr' THEN true END)),
               r.employee_id, v_det
          FROM l;
        IF FOUND THEN v_sent := v_sent + 1; ELSE v_skipped := v_skipped + 1; END IF;
      EXCEPTION WHEN OTHERS THEN
        v_failed := v_failed + 1;
        RAISE WARNING 'resignation_notice_run: a recipient failed (SQLSTATE %)', SQLSTATE;   -- constant text + the code only (no names, no ids)
      END;
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('sent', v_sent, 'skipped', v_skipped, 'failed', v_failed, 'no_hr', v_no_hr, 'disabled', v_disabled);
END
$$;

COMMENT ON FUNCTION public.resignation_notice_run(date) IS
  'Nightly resignation reminders (#2607): per live letter filing and recipient, the most urgent crossed tier of {30,14,7} once per generation, or the overdue alert once per (filing, overdue_cycle). In-app only. Service role only.';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 4. The registry rows (in-app only, mandatory; the recipients are decided in SQL above, the audience here is informational)
-- ---------------------------------------------------------------------------------------------------------------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'resignation_last_day_sa', 'A guard of your site is leaving soon',
   'Tells the site''s supervisor that a guard with a resignation letter on file has a last working day coming (30, 14 and 7 days before) or past without being marked resigned.',
   'Deployment', 'high', true, true, ARRAY['in_app']::text[], true, '[{"t":"detachment_supervisor"}]'::jsonb, false, '2026-11-28'),
  ('personal', 'resignation_last_day_hr', 'A guard with a resignation letter is leaving soon',
   'Tells HR that a guard with a resignation letter on file has a last working day coming (30, 14 and 7 days before) or past without being marked resigned.',
   'Deployment', 'high', true, true, ARRAY['in_app']::text[], true, '[{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"}]'::jsonb, false, '2026-11-28')
ON CONFLICT (source, key) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 5. The catalog guard, replaced: switching the letter on needs BOTH nightly runs
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.document_types_resignation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.key IS DISTINCT FROM 'resignation_letter' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'resignation_type_locked' USING ERRCODE = '22023';
  END IF;
  IF NEW.key IS DISTINCT FROM OLD.key
     OR NEW.requires_expiry IS DISTINCT FROM OLD.requires_expiry
     OR NEW.reminder_days IS DISTINCT FROM OLD.reminder_days THEN
    RAISE EXCEPTION 'resignation_type_locked' USING ERRCODE = '22023';
  END IF;
  -- the type can be switched on only when the reminders AND the auto-filed Resignation movement both exist
  IF NEW.is_active IS TRUE AND OLD.is_active IS NOT TRUE
     AND (to_regprocedure('public.resignation_notice_run(date)') IS NULL
          OR to_regprocedure('public.resignation_overdue_movement_run(date)') IS NULL) THEN
    RAISE EXCEPTION 'resignation_type_not_ready' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 6. ACLs: service role only
-- ---------------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.resignation_hr_users()          FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_hr_users()       TO service_role;
REVOKE ALL ON FUNCTION public.resignation_notice_run(date)    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_notice_run(date) TO service_role;
REVOKE ALL ON FUNCTION public.document_types_resignation_guard() FROM PUBLIC, anon, authenticated, service_role;

DO $post$
BEGIN
  IF (SELECT count(*) FROM public.notification_registry WHERE source = 'personal' AND key IN ('resignation_last_day_sa', 'resignation_last_day_hr')
        AND channels = ARRAY['in_app']::text[] AND mandatory AND enabled) <> 2 THEN
    RAISE EXCEPTION 'resignation notices: the two registry rows (in_app only, mandatory, enabled)';
  END IF;
  IF has_function_privilege('anon', 'public.resignation_notice_run(date)', 'EXECUTE') OR has_function_privilege('authenticated', 'public.resignation_notice_run(date)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.resignation_hr_users()', 'EXECUTE') OR has_function_privilege('authenticated', 'public.resignation_hr_users()', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.resignation_notice_run(date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'resignation notices: EXECUTE must be service_role only';
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = 'public.resignation_notice_run(date)'::regprocedure) THEN
    RAISE EXCEPTION 'resignation notices: the run must be SECURITY DEFINER with a pinned search_path';
  END IF;
  IF EXISTS (SELECT 1 FROM public.document_types WHERE key = 'resignation_letter' AND is_active) THEN
    RAISE EXCEPTION 'resignation notices: the letter type must stay INACTIVE in this migration';
  END IF;
END
$post$;
