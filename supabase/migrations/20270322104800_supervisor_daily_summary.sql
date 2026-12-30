-- One daily summary for supervisors (EW #537).
--
-- 1. Registry rows: portal.daily_summary (mandatory) and dar.getting_started (optional).
-- 2. replace_supervisor_daily_summary: the morning run replaces the unread summaries in one transaction.
-- 3. cron_dar_check_deadlines (body of 20260918110000): skips a work date earlier than the site's first submitted/amended DAR
--    since DAR was switched on, and writes its per-supervisor notice only while the summary kind is absent, off or not routed.
-- The app works before and after this is applied: with no summary row it keeps writing the immediate notices.

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('supervisor', 'portal.daily_summary', 'Daily summary for supervisors',
   'One notice each morning listing what needs attention at the supervisor''s sites: expired and expiring files, training, long runs of work days, overdue accessibility reports, missed inspection rounds and missed daily reports.',
   'Deployment', 'medium', false, true, ARRAY['in_app']::text[], true, '[{"t":"detachment_supervisor"}]'::jsonb, true, '2026-12-29'),
  ('supervisor', 'dar.getting_started', 'DAR is on but nothing has been filed yet',
   'Once a week, tells the supervisor and Deployment staff that a site has the daily activity report switched on but has never filed one, and what to do first.',
   'DAR & Coverage', 'low', false, true, ARRAY['in_app']::text[], false,
   '[{"t":"detachment_supervisor"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb, true, '2026-12-29')
ON CONFLICT (source, key) DO NOTHING;

-- p_rows: [{recipient_user_id, detachment_id|null, title, body, payload}], one per login with something to say today.
CREATE OR REPLACE FUNCTION public.replace_supervisor_daily_summary(p_date date, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_removed int := 0;
  v_inserted int := 0;
BEGIN
  IF p_date IS NULL OR p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'p_date and a p_rows array are required' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('portal.daily_summary'));

  -- Every unread summary up to this date goes: listed people get a fresh one, the others have nothing to say today.
  DELETE FROM supervisor_notifications n
   WHERE n.kind = 'portal.daily_summary'
     AND n.read_at IS NULL AND n.dismissed_at IS NULL
     AND coalesce(n.payload->>'date', '') <= p_date::text;
  GET DIAGNOSTICS v_removed = ROW_COUNT;

  INSERT INTO supervisor_notifications (recipient_user_id, kind, priority, detachment_id, title, body, payload)
  SELECT r.recipient_user_id, 'portal.daily_summary', 'medium', r.detachment_id, r.title, r.body,
         coalesce(r.payload, '{}'::jsonb) || jsonb_build_object('date', p_date::text, 'mandatory', true)
    FROM jsonb_to_recordset(p_rows)
           AS r(recipient_user_id uuid, detachment_id uuid, title text, body text, payload jsonb)
   -- already read or dismissed today's (or a newer one exists): a rerun does not repeat it
   WHERE NOT EXISTS (
     SELECT 1 FROM supervisor_notifications s
      WHERE s.recipient_user_id = r.recipient_user_id
        AND s.kind = 'portal.daily_summary'
        AND s.payload->>'date' >= p_date::text
   );
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  RETURN jsonb_build_object('removed', v_removed, 'inserted', v_inserted);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.replace_supervisor_daily_summary(date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_supervisor_daily_summary(date, jsonb) TO service_role;
COMMENT ON FUNCTION public.replace_supervisor_daily_summary(date, jsonb) IS
  'Morning supervisor summary: in one locked transaction removes unread summaries and inserts today''s. Service role only.';

CREATE OR REPLACE FUNCTION public.cron_dar_check_deadlines()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_now timestamptz := now();
  v_escalations_fired int := 0;
  v_skipped_unencodable int := 0;
  v_skipped_not_started int := 0;
  v_summary_on boolean;
  rec record;
BEGIN
  -- Serialize overlapping runs. pg_cron normally skips overlaps but this is
  -- belt-and-suspenders against a slow run still in flight.
  IF NOT pg_try_advisory_xact_lock(hashtext('cron_dar_check_deadlines')) THEN
    RETURN jsonb_build_object('skipped', 'overlap', 'ran_at', v_now);
  END IF;

  -- The morning summary carries the missed-DAR line while its kind is on AND routed (the morning run's own rule); otherwise
  -- the immediate notice is still written.
  v_summary_on := EXISTS (
    SELECT 1 FROM notification_registry r
    WHERE r.source = 'supervisor' AND r.key = 'portal.daily_summary' AND r.enabled AND r.route_via_registry
  );

  FOR rec IN
    SELECT
      d.id AS detachment_id,
      wd.work_date,
      public.dar_deadline_ts(d.id, wd.work_date) + interval '60 minutes' AS escalation_ts,
      -- Could this site have encoded a DAR for THIS date? An active post that
      -- did not exist yet on the work date does not make that date encodable.
      EXISTS (
        SELECT 1 FROM detachment_posts p
        WHERE p.detachment_id = d.id
          AND p.is_active
          AND (p.created_at AT TIME ZONE 'Asia/Manila')::date <= wd.work_date
      ) AS encodable,
      -- Nothing filed from the day DAR was switched on up to THIS work date: the site had not started yet (the never_filed
      -- rule of dar_not_filed_digest_v2, per date, so a first filing does not expose the days before it).
      NOT EXISTS (
        SELECT 1 FROM dar_entries f
        WHERE f.detachment_id = d.id
          AND f.draft_or_submitted IN ('submitted','amended')
          AND f.work_date >= coalesce((d.dar_enabled_at AT TIME ZONE 'Asia/Manila')::date, '-infinity'::date)
          AND f.work_date <= wd.work_date
      ) AS not_started
    FROM detachments d
    CROSS JOIN LATERAL (
      SELECT ((v_now AT TIME ZONE 'Asia/Manila')::date - g) AS work_date
      FROM generate_series(0, 2) AS g
    ) wd
    WHERE d.is_dar_enabled = true
      AND d.status IN ('operational', 'single_post')
      AND d.dar_submit_deadline_minutes > 0
  LOOP
    IF rec.not_started THEN
      v_skipped_not_started := v_skipped_not_started + 1;
      CONTINUE;
    END IF;

    -- Nothing to encode on this date: no sentinel, no notification. Counted so
    -- the Cron Health page shows this is a deliberate skip, not a dead sweep.
    IF NOT rec.encodable THEN
      v_skipped_unencodable := v_skipped_unencodable + 1;
      CONTINUE;
    END IF;

    -- Not yet at deadline+60min (or the detachment vanished mid-sweep).
    IF rec.escalation_ts IS NULL OR v_now < rec.escalation_ts THEN
      CONTINUE;
    END IF;

    -- Already escalated for this date (sentinel column OR side-table row).
    IF EXISTS (
      SELECT 1 FROM dar_entries
      WHERE detachment_id = rec.detachment_id
        AND work_date = rec.work_date
        AND escalation_fired_at IS NOT NULL
    )
    OR EXISTS (
      SELECT 1 FROM dar_escalations
      WHERE detachment_id = rec.detachment_id
        AND work_date = rec.work_date
    ) THEN
      CONTINUE;
    END IF;

    -- Any submitted/amended row blocks escalation.
    IF EXISTS (
      SELECT 1 FROM dar_entries
      WHERE detachment_id = rec.detachment_id
        AND work_date = rec.work_date
        AND draft_or_submitted IN ('submitted','amended')
    ) THEN
      CONTINUE;
    END IF;

    -- Stamp the sentinel. If any dar_entries rows exist (drafts), set their
    -- escalation_fired_at; otherwise log to the side table.
    UPDATE dar_entries
    SET escalation_fired_at = v_now
    WHERE detachment_id = rec.detachment_id
      AND work_date = rec.work_date;
    IF NOT FOUND THEN
      INSERT INTO dar_escalations (detachment_id, work_date, fired_at)
      VALUES (rec.detachment_id, rec.work_date, v_now)
      ON CONFLICT (detachment_id, work_date) DO NOTHING;
    END IF;

    -- Fan out supervisor notifications. The partial unique index from Task 1
    -- (idx_supervisor_notifs_dar_deadline_dedup, partial WHERE kind='dar.deadline_missed')
    -- + ON CONFLICT on the index's expression columns prevents duplicate rows
    -- if two cron invocations somehow slipped past the advisory lock.
    INSERT INTO supervisor_notifications (
      recipient_user_id, kind, priority, detachment_id, title, body, payload
    )
    SELECT DISTINCT
      uid,
      'dar.deadline_missed',
      'high',
      rec.detachment_id,
      'DAR deadline missed',
      -- Names the date: the deadline can now fall on the day AFTER the work
      -- date, so "today's report" would have been wrong most of the time.
      'The Daily Activity Report for ' || to_char(rec.work_date, 'FMDD Mon YYYY')
        || ' was not submitted by the deadline. Please file it now.',
      jsonb_build_object(
        'detachment_id', rec.detachment_id,
        'work_date', rec.work_date::text,
        'mandatory', true
      )
    FROM (
      SELECT e.user_id AS uid
      FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = rec.detachment_id AND e.user_id IS NOT NULL
      UNION
      SELECT unnest(e.linked_user_ids) AS uid
      FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = rec.detachment_id
        AND e.linked_user_ids IS NOT NULL
      UNION
      SELECT e.user_id AS uid
      FROM dar_supervisor_coverage cov
      JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = rec.detachment_id
        AND cov.revoked_at IS NULL
        AND rec.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND e.user_id IS NOT NULL
      UNION
      SELECT unnest(e.linked_user_ids) AS uid
      FROM dar_supervisor_coverage cov
      JOIN employees e ON e.id = cov.covering_employee_id
      WHERE cov.detachment_id = rec.detachment_id
        AND cov.revoked_at IS NULL
        AND rec.work_date BETWEEN cov.covering_from AND cov.covering_until
        AND e.linked_user_ids IS NOT NULL
    ) s
    WHERE uid IS NOT NULL AND NOT v_summary_on
    ON CONFLICT (recipient_user_id, kind, (payload->>'detachment_id'), (payload->>'work_date'))
      WHERE kind = 'dar.deadline_missed'
      DO NOTHING;

    v_escalations_fired := v_escalations_fired + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'fired', v_escalations_fired,
    'skipped_unencodable', v_skipped_unencodable,
    'skipped_not_started', v_skipped_not_started,
    'ran_at', v_now
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cron_dar_check_deadlines() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.cron_dar_check_deadlines() TO service_role;

COMMENT ON FUNCTION public.cron_dar_check_deadlines() IS
  'Every 15 min: stamps a missed DAR for each of the last three PHT work dates past dar_deadline_ts + 60 min, and notifies the '
  'site''s supervisors and coverers only while the portal.daily_summary kind is absent, off or not routed. Skips a (site, date) '
  'earlier than the first submitted or amended DAR since DAR was switched on, and one with no active post. Returns fired / '
  'skipped_unencodable / skipped_not_started.';
