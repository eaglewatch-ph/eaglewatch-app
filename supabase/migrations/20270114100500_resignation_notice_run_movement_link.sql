-- Resignation records PR 3b, part 5 (#2607 ruling f, decision 6): the overdue alert names the Resignation movement that is waiting.
--
-- WHY. The tier -1 alert ("the last day has passed") goes to the supervisors and HR. Since the nightly run (20270114100300) files a PENDING Resignation
-- movement for Discipline or Deployment to acknowledge, or a person may have filed one, the alert should point at it instead of leaving HR to wonder
-- whether anything is happening.
--
-- WHAT. CREATE OR REPLACE resignation_notice_run(date), the WHOLE body of the newest definition (20270113100500, letter locked FOR SHARE SKIP LOCKED) and
-- every SET / ACL restated; the one change is the payload key `movement_id`, tier -1 only (a tier 30 / 14 / 7 notice never carries it), chosen under the
-- same locks as the rest of the notice:
--   (a) the run row LOGGED for THIS (filing, overdue cycle, last day) while it is open (pending / needs_review): a correction between the two nightly runs
--       changes the last day, so the old key's row is not named; or else
--   (b) a person's waiting Resignation (the predicate of resignation_person_waiting: `resigned`, pending / needs_review, unapplied, NOT in the run's log)
--       only when EXACTLY one exists (two: there is no single row to name); or else
--   (c) no key (acknowledged, cancelled, withdrawn, none: nothing is waiting).
-- The render (lib/notifications/render-personal.ts) adds the sentence only for a well-formed uuid.
--
-- LOCKS. Unchanged: run advisory -> employee row SHARE SKIP LOCKED -> letter row SHARE SKIP LOCKED. The movement lookup is a plain read (no row lock): a
-- movement that changes status right after the read is a one-night-old pointer at worst, and the notice is once per (filing, cycle).
--
-- BACKOUT: restore the previous body (20270113100500); nothing else changes.
-- Proven in supabase/tests/resignation_notices.test.sql (N8) and lib/notifications/__tests__/render-personal.test.ts.
SET LOCAL lock_timeout = '5s';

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
  v_rec     public.employee_document_records;
  v_mv      uuid;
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
    -- the LETTER row too (#2772): FOR SHARE SKIP LOCKED, held to the end of the run. A correction of the last day (or any other write of the
    -- letter) that is already in progress holds the row: skip, the next run sends it. One that starts after this line waits for the run and so
    -- lands serially after the notice. One that committed between the outer read and this lock is caught by the comparison below, on the LOCKED
    -- row: the notice carries exactly the last day the letter has under the lock. Order: run advisory -> employee row (SHARE) -> letter row (SHARE);
    -- the run never waits for either (SKIP LOCKED) and never takes the per-employee advisory lock, so there is no cycle with a letter writer
    -- (employee row -> advisory -> letter row).
    SELECT rec2.* INTO v_rec FROM public.employee_document_records rec2 WHERE rec2.id = r.rec_id FOR SHARE SKIP LOCKED;
    IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
    IF NOT (public.resignation_filing_live(v_rec)
            AND v_rec.document_type_id IS NOT DISTINCT FROM v_letter
            AND v_rec.filing_id IS NOT DISTINCT FROM r.filing_id AND v_rec.generation IS NOT DISTINCT FROM r.generation
            AND v_rec.expiry_date IS NOT DISTINCT FROM r.expiry_date AND v_rec.overdue_cycle IS NOT DISTINCT FROM r.overdue_cycle) THEN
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

    -- the overdue alert names the Resignation movement that is waiting (decision 6): the run row logged for THIS key while it is open, else a person's
    -- waiting one when exactly one exists, else nothing. Tier -1 only.
    v_mv := NULL;
    IF v_tier = -1 THEN
      SELECT g.id INTO v_mv
        FROM public.resignation_overdue_movement_log ml
        JOIN public.guard_movement_reports g ON g.id = ml.movement_id
       WHERE ml.outcome = 'filed' AND ml.filing_id = r.filing_id AND ml.overdue_cycle = r.overdue_cycle AND ml.last_day = r.expiry_date
         AND g.review_status IN ('pending', 'needs_review')
       ORDER BY ml.id DESC LIMIT 1;
      IF v_mv IS NULL THEN
        SELECT (array_agg(g.id))[1] INTO v_mv
          FROM public.guard_movement_reports g
         WHERE g.guard_id = r.employee_id AND g.movement_type = 'resigned'
           AND g.review_status IN ('pending', 'needs_review') AND g.applied_to_status IS NOT TRUE
           AND NOT EXISTS (SELECT 1 FROM public.resignation_overdue_movement_log ml WHERE ml.movement_id = g.id)
        HAVING count(*) = 1;
      END IF;
    END IF;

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
                 'paper', v_paper, 'paper_by', v_paper_by, 'site', v_site, 'no_sa', CASE WHEN NOT v_has_sa AND rcp.role = 'hr' THEN true END,
                 'movement_id', v_mv)),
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
  'Nightly resignation reminders (#2607): per live letter filing and recipient, the most urgent crossed tier of {30,14,7} once per generation, or the overdue alert once per (filing, overdue_cycle), naming the waiting Resignation movement (payload movement_id, tier -1 only). In-app only. Holds the guard row and the letter row (FOR SHARE SKIP LOCKED) from check to send (#2772). Service role only.';

REVOKE ALL ON FUNCTION public.resignation_notice_run(date)    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_notice_run(date) TO service_role;

DO $post$
BEGIN
  IF has_function_privilege('anon', 'public.resignation_notice_run(date)', 'EXECUTE') OR has_function_privilege('authenticated', 'public.resignation_notice_run(date)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.resignation_notice_run(date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'resignation notice run: EXECUTE must be service_role only';
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public'] AND p.prosrc LIKE '%FROM public.employee_document_records rec2 WHERE rec2.id = r.rec_id FOR SHARE SKIP LOCKED%'
                    AND p.prosrc LIKE '%''movement_id'', v_mv%'
            FROM pg_proc p WHERE p.oid = 'public.resignation_notice_run(date)'::regprocedure) THEN
    RAISE EXCEPTION 'resignation notice run: must be SECURITY DEFINER, search_path pinned, and lock the letter row FOR SHARE SKIP LOCKED';
  END IF;
  IF EXISTS (SELECT 1 FROM public.document_types WHERE key = 'resignation_letter' AND is_active) THEN
    RAISE EXCEPTION 'resignation notice run: the letter type must stay INACTIVE in this migration';
  END IF;
END
$post$;
